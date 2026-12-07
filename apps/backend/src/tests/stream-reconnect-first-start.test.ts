import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";

// A wait that began with a Start, with no stream before it, in the words the
// device sends. These drive the production window (stream-reconnect-wiring.ts)
// with its real notifications and its real status frames; only the clock, the
// config, the links, the launch and what the gateway's log says about the
// input are stood in for.

import * as config from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import * as restart from "../modules/streaming/connection-restart.ts";
import * as recovery from "../modules/streaming/network-input-recovery.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	INPUT_PROBE_MS,
	INPUT_WAIT_MAX_MS,
	type RestartFailure,
} from "../modules/streaming/stream-reconnect.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import * as notifications from "../modules/ui/notifications.ts";
import * as sockets from "../modules/ui/websocket-server.ts";

const WINDOW_S = 60;
const KEEP_TRYING = {
	schema: 1,
	kind: "command",
	command: "keep-reconnecting",
	labelKey: "notifications.keepTrying",
} as const;

type Told = {
	readonly name: string;
	readonly msg: string;
	readonly key: string | undefined;
	readonly params: Record<string, unknown> | undefined;
	readonly persistent: boolean;
	readonly action: unknown;
};

function box(pipeline: "network" | "hdmi" = "network") {
	const input = pipeline === "network" ? ("rtmp" as const) : undefined;
	let live = false;
	let away: "empty" | undefined = input === undefined ? undefined : "empty";
	const told: Told[] = [];
	const frames: unknown[] = [];
	const spies = [
		spyOn(config, "getConfig").mockReturnValue({
			auto_reconnect: true,
			auto_reconnect_max_s: WINDOW_S,
			pipeline: "rtmp-pipeline",
		} as never),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(streaming, "getIsStreaming").mockImplementation(() => live),
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue(input),
		spyOn(recovery, "networkInputPublisherAway").mockImplementation(() => away),
		spyOn(recovery, "networkInputLikelyEmpty").mockReturnValue(
			input !== undefined,
		),
		spyOn(recovery, "emptyNetworkInputAfterStart").mockResolvedValue(input),
		// The engine cannot start a pipeline whose input is empty.
		spyOn(restart, "restartStart").mockResolvedValue({
			result: "failed",
			failure: { phase: "start-rpc", class: "engine_internal" },
		} as never),
		spyOn(sockets, "broadcastMsg").mockImplementation(((
			type: string,
			data: unknown,
		) => {
			if (type === "status") frames.push(data);
		}) as never),
	];
	const broadcast = notifications.notificationBroadcast;
	const notice = spyOn(
		notifications,
		"notificationBroadcast",
	).mockImplementation((...args) => {
		const [name, , msg, , persistent, , , key, params, opts] = args;
		told.push({
			name,
			msg,
			key,
			params: params as Told["params"],
			persistent: persistent === true,
			action: opts?.action,
		});
		return broadcast(...args);
	});
	const emit = spyOn(events, "emitEvent").mockImplementation(() => {});
	wiring.resetStreamReconnectForTest();
	return {
		told,
		frames,
		emit,
		goLive: () => {
			live = true;
		},
		/** The gateway's log shows a publisher on the input. */
		cameraSends: () => {
			away = undefined;
		},
		standing: (name: string) => notifications.notificationExists(name),
		restore: () => {
			for (const spy of [...spies, notice, emit]) spy.mockRestore();
		},
	};
}

/** Lets what a timer started (lazy imports, the launch) settle. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

async function pass(ms: number): Promise<void> {
	// In steps: the window's timers start work that sets the next timer.
	for (let done = 0; done < ms; done += 1_000) {
		jest.advanceTimersByTime(Math.min(1_000, ms - done));
		await settle();
	}
}

/** What was told, without the action (its token differs per window). */
const words = (told: readonly Told[]) =>
	told.map(({ action: _action, ...rest }) => rest);

describe("a wait that began with a Start, in the device's words", () => {
	let b: ReturnType<typeof box>;

	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(1_000_000);
		b = box();
	});

	afterEach(() => {
		// A Stop ends any window a case left open, with its timers.
		noteOperatorStopIntent();
		wiring.resetStreamReconnectForTest();
		for (const name of [
			"connection_restart_failed",
			"connection_restarted",
			"stream_autostart_failed",
		])
			notifications.notificationRemove(name);
		b.restore();
		jest.useRealTimers();
	});

	test("the page hears that it is a first start before it hears of a restart", async () => {
		expect(await wiring.reconnectAfterStartWithoutInput()).toBe("rtmp");
		// Up to the first attempt, which is what the page calls a restart.
		await pass(INPUT_PROBE_MS + 1_000);

		const kinds = b.frames.flatMap((frame) =>
			typeof frame !== "object" || frame === null
				? []
				: "connection_restarting" in frame
					? [`restarting:${frame.connection_restarting}`]
					: "stream_reconnect" in frame
						? [
								(frame.stream_reconnect as { first_start?: true } | null)
									?.first_start === true
									? "window:first-start"
									: "window",
							]
						: [],
		);
		// Without the window's frame first, the page shows "Reconnecting" for
		// as long as the two frames are apart.
		expect(kinds).toContain("restarting:true");
		expect(kinds.indexOf("window:first-start")).toBeGreaterThanOrEqual(0);
		expect(kinds.indexOf("window:first-start")).toBeLessThan(
			kinds.indexOf("restarting:true"),
		);
		expect(kinds).not.toContain("window");
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
			first_start: true,
			input: "rtmp",
		});
	});

	test("the stream that then starts is announced as started", async () => {
		await wiring.reconnectAfterStartWithoutInput();
		await settle();
		b.goLive();
		wiring.noteStreamCommittedForReconnect();

		expect(words(b.told)).toEqual([
			{
				name: "connection_restarted",
				msg: "Stream started.",
				key: "notifications.streamStarted",
				params: undefined,
				persistent: false,
			},
		]);
		expect(wiring.getStreamReconnectStatus()).toBeNull();
	});

	test("a wait from the page's Start runs out with the window's notice, in first-start words", async () => {
		await wiring.reconnectAfterStartWithoutInput();
		await pass((WINDOW_S + 5) * 1_000);

		expect(words(b.told)).toEqual([
			{
				name: "connection_restart_failed",
				msg: "No video arrived on the RTMP input. The stream starts when your camera or encoder sends to it.",
				key: "notifications.startWaitExpiredNoInput",
				params: { protocol: "RTMP" },
				persistent: true,
			},
		]);
		expect(b.told[0]?.action).toMatchObject(KEEP_TRYING);
		expect(b.standing("connection_restart_failed")).toBeDefined();
		expect(b.standing("stream_autostart_failed")).toBeUndefined();
		expect(b.emit.mock.calls.map(([code]) => code)).not.toContain(
			"stream_autostart_failed",
		);
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "expired",
			first_start: true,
		});

		// The camera did not come within the time its return still starts the
		// stream: the notice says so, in the same place.
		await pass(INPUT_WAIT_MAX_MS + 5_000);
		expect(words(b.told.slice(1))).toEqual([
			{
				name: "connection_restart_failed",
				msg: "No video arrived on the RTMP input. Nothing is retrying now.",
				key: "notifications.startWaitExpiredNoInputEnded",
				params: { protocol: "RTMP" },
				persistent: true,
			},
		]);
	});

	test("a wait from the Start at boot runs out with that Start's notice, and no second one", async () => {
		await wiring.reconnectAfterStartWithoutInput(undefined, "boot");
		await pass((WINDOW_S + 5) * 1_000);

		expect(words(b.told)).toEqual([
			{
				name: "stream_autostart_failed",
				msg: "Automatic stream start failed. No video arrived on the RTMP input. The stream starts when your camera or encoder sends to it.",
				key: "notifications.streamAutostartFailed",
				params: { wait: "no_input", protocol: "RTMP", resumes: true },
				persistent: true,
			},
		]);
		expect(b.told[0]?.action).toMatchObject(KEEP_TRYING);
		expect(b.standing("stream_autostart_failed")).toBeDefined();
		expect(b.standing("connection_restart_failed")).toBeUndefined();
		const autostartEvents = () =>
			b.emit.mock.calls.filter(([code]) => code === "stream_autostart_failed");
		expect(autostartEvents()).toEqual([
			["stream_autostart_failed", { reason: "wait_ended_no_input" }],
		]);

		// The correction replaces the text and records nothing again.
		await pass(INPUT_WAIT_MAX_MS + 5_000);
		expect(words(b.told.slice(1))).toEqual([
			{
				name: "stream_autostart_failed",
				msg: "Automatic stream start failed. No video arrived on the RTMP input. Nothing is retrying now.",
				key: "notifications.streamAutostartFailed",
				params: { wait: "no_input", protocol: "RTMP" },
				persistent: true,
			},
		]);
		expect(autostartEvents()).toHaveLength(1);
		expect(b.standing("connection_restart_failed")).toBeUndefined();
	});

	test("the camera's return opens the boot wait again: running out a second time changes the notice and records nothing again", async () => {
		await wiring.reconnectAfterStartWithoutInput(undefined, "boot");
		await pass((WINDOW_S + 5) * 1_000);
		const autostartEvents = () =>
			b.emit.mock.calls.filter(([code]) => code === "stream_autostart_failed");
		expect(autostartEvents()).toHaveLength(1);

		b.cameraSends();
		const reconnect = await wiring.streamReconnect();
		expect(reconnect.inputReturned()).toBe("reopened");
		expect(b.standing("stream_autostart_failed")).toBeUndefined();

		// The engine still cannot start it, and the window runs out again.
		await pass((WINDOW_S + 5) * 1_000);
		expect(b.told.at(-1)).toMatchObject({
			name: "stream_autostart_failed",
			msg: "Automatic stream start failed. Couldn't start the stream on the links that are up. Nothing is retrying now.",
			params: { wait: "start_failed" },
		});
		expect(b.standing("stream_autostart_failed")).toBeDefined();
		expect(b.standing("connection_restart_failed")).toBeUndefined();
		expect(autostartEvents()).toEqual([
			["stream_autostart_failed", { reason: "wait_ended_no_input" }],
		]);
	});

	test("Keep trying takes the Start at boot's notice away and makes the wait the person's", async () => {
		await wiring.reconnectAfterStartWithoutInput(undefined, "boot");
		await pass((WINDOW_S + 5) * 1_000);
		expect(b.standing("stream_autostart_failed")).toBeDefined();
		const token = (b.told[0]?.action as { token?: string } | undefined)?.token;
		expect(typeof token).toBe("string");

		expect(await wiring.keepReconnecting(token as string)).toBe("reconnecting");
		expect(b.standing("stream_autostart_failed")).toBeUndefined();

		// The wait they asked for ends in the window's own notice.
		await pass((WINDOW_S + 5) * 1_000);
		expect(b.told.at(-1)).toMatchObject({
			name: "connection_restart_failed",
			key: "notifications.startWaitExpiredNoInput",
		});
		expect(b.standing("stream_autostart_failed")).toBeUndefined();
	});

	test("a notice of the Start at boot that the window did not raise is not the window's to take", async () => {
		notifications.notificationBroadcast(
			"stream_autostart_failed",
			"error",
			"Automatic stream start failed.",
			0,
			true,
			true,
		);
		b.told.length = 0;
		await wiring.reconnectAfterStartWithoutInput();
		await pass((WINDOW_S + 5) * 1_000);
		const action = b.told.at(-1)?.action as { token: string };
		expect(await wiring.keepReconnecting(action.token)).toBe("reconnecting");

		expect(b.standing("stream_autostart_failed")).toBeDefined();
	});
});

describe("a wait that began with a running stream keeps its words", () => {
	let b: ReturnType<typeof box>;
	// Every link was lost, and the Start after it failed. An HDMI pipeline.
	const failure: RestartFailure = { totalLoss: true };

	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(1_000_000);
		b = box("hdmi");
	});

	afterEach(() => {
		noteOperatorStopIntent();
		wiring.resetStreamReconnectForTest();
		notifications.notificationRemove("connection_restart_failed");
		notifications.notificationRemove("connection_restarted");
		b.restore();
		jest.useRealTimers();
	});

	test("its stream is announced as reconnected", async () => {
		await wiring.reconnectAfterRestartFailure(failure, () => true);
		await settle();
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});
		expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("first_start");
		b.goLive();
		wiring.noteStreamCommittedForReconnect();

		expect(words(b.told)).toEqual([
			{
				name: "connection_restarted",
				msg: "Stream reconnected.",
				key: "notifications.streamReconnected",
				params: undefined,
				persistent: false,
			},
		]);
	});

	test("its end says that it could not reconnect", async () => {
		await wiring.reconnectAfterRestartFailure(failure, () => true);
		await pass((WINDOW_S + 5) * 1_000);

		expect(b.told.at(-1)).toMatchObject({
			name: "connection_restart_failed",
			key: "notifications.reconnectExpiredStartFailed",
			msg: "Couldn't reconnect: the stream didn't start again on the links that are up. Nothing is retrying now.",
		});
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "expired",
		});
		expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("first_start");
		expect(b.told.map((t) => t.name)).not.toContain("stream_autostart_failed");
	});
});

// A power cut in mid-stream with Start at boot on: the window is open for the
// stream that ran when the box's own Start fails on the empty input.
describe("a Start at boot that joins a window still reconnecting a stream that ran", () => {
	let b: ReturnType<typeof box>;
	const failure: RestartFailure = { totalLoss: false, inputLost: true };

	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(1_000_000);
		b = box();
	});

	afterEach(() => {
		noteOperatorStopIntent();
		wiring.resetStreamReconnectForTest();
		notifications.notificationRemove("connection_restart_failed");
		notifications.notificationRemove("connection_restarted");
		notifications.notificationRemove("stream_autostart_failed");
		b.restore();
		jest.useRealTimers();
	});

	async function joined(): Promise<void> {
		await wiring.reconnectAfterRestartFailure(failure, () => true);
		await pass(INPUT_PROBE_MS);
		expect(
			await wiring.reconnectAfterStartWithoutInput(undefined, "boot"),
		).toBe("rtmp");
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});
		expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("first_start");
	}

	test("the window runs out as the reconnect it is, with no notice or event of that Start", async () => {
		await joined();
		await pass((WINDOW_S + 5) * 1_000);

		expect(b.told.at(-1)).toMatchObject({
			name: "connection_restart_failed",
			key: "notifications.reconnectExpiredNoInput",
			persistent: true,
		});
		expect(b.told.at(-1)?.msg).toStartWith("Couldn't reconnect");
		expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("first_start");
		expect(b.told.map((t) => t.name)).not.toContain("stream_autostart_failed");
		expect(b.standing("stream_autostart_failed")).toBeUndefined();
		expect(b.emit.mock.calls.map(([code]) => code)).not.toContain(
			"stream_autostart_failed",
		);
	});

	test("the stream that starts in it is announced as reconnected", async () => {
		await joined();
		b.goLive();
		wiring.noteStreamCommittedForReconnect();

		expect(words(b.told).at(-1)).toEqual({
			name: "connection_restarted",
			msg: "Stream reconnected.",
			key: "notifications.streamReconnected",
			params: undefined,
			persistent: false,
		});
	});
});
