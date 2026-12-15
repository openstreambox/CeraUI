import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StartFailureClass } from "@ceraui/rpc/schemas";

// The box stops a running stream to start it again (a profile push, a
// connection restart), and the receiver does not answer that one Start. The
// orchestrator, the profile wiring, the connection restart, the reconnect
// window and the notices are the real ones; only the clock, the links and what
// the engine answers a Start are stood in for.

import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	configureActiveProfileReporter,
	resetActiveProfileReporter,
} from "../modules/remote-control/active-profile-reporter.ts";
import { wireActiveProfileReporter } from "../modules/remote-control/active-profile-wiring.ts";
import {
	handleSetProfile,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import * as marker from "../modules/streaming/armed-stream-marker.ts";
import * as audio from "../modules/streaming/audio.ts";
import {
	type ConnectionRestartDeps,
	connectionRestartDeps,
	createAutoRestart,
	requestConnectionRestart,
} from "../modules/streaming/connection-restart.ts";
import {
	resetLifecycleInterlock,
	tryAcquireLifecycle,
} from "../modules/streaming/lifecycle-admission.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import { recordAcceptedStreamProfile } from "../modules/streaming/stream-launch-ownership.ts";
import {
	getStreamLifecycleState,
	seedStreamLifecycleState,
	updateStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";
import { streamProfileOf } from "../modules/streaming/stream-profile.ts";
import * as reconnecting from "../modules/streaming/stream-reconnect-wiring.ts";
import * as restoration from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import {
	raiseStartTerminalNotice,
	reportStartTerminalFailure,
} from "../modules/streaming/stream-start-retry-reporting.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import * as runtime from "../modules/streaming/streamloop/session.ts";
import * as streamloop from "../modules/streaming/streamloop.ts";
import * as notifications from "../modules/ui/notifications.ts";

const WINDOW_S = 60;

type Answer = Awaited<ReturnType<typeof runtime.start>>;
/** A Start the engine refused, and after which it answered that it is idle. */
const refused = (cls: StartFailureClass) => (): never => {
	throw new StreamStartFailure(
		typedStartFailure("attempt", "start-rpc", cls, -32603),
		"idle",
	);
};
/** What the link preparation throws when no link can reach the receiver. */
const NO_LINK_LEFT = (): never => {
	throw new StreamStartFailure(
		classifyStartFailure(
			"params",
			new Error("no_available_network_connections"),
			"attempt",
		),
	);
};
const ACCEPTED = (): Answer => ({ success: true });
const NO_ANSWER = refused("receiver_unreachable");
const CAMERA_GONE = refused("capture_source_unavailable");

/** What `start()` answers when it refuses a saved setting. */
const SETTING_REFUSED = (): Answer => ({
	success: false,
	error: "start_invalid",
	reason: "start_invalid",
	phase: "params",
	local: true,
});

/** Lets what a timer started (lazy imports, the launch) settle. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 60; turn++) await Promise.resolve();
}

async function pass(ms: number): Promise<void> {
	for (let done = 0; done < ms; done += 1_000) {
		jest.advanceTimersByTime(Math.min(1_000, ms - done));
		await settle();
	}
}

async function box() {
	const directory = await mkdtemp(join(tmpdir(), "restart-receiver-"));
	const priorPath = getConfigFilePath();
	const prior = { ...getConfig() };
	const priorLifecycle = getStreamLifecycleState();
	setConfigFilePath(join(directory, "config.json"));
	Object.assign(getConfig(), {
		srt_latency: 3000,
		auto_reconnect: true,
		auto_reconnect_max_s: WINDOW_S,
	});
	let live = false;
	let links = ["192.0.2.1"];
	/** What the engine answers the Starts the box runs itself. */
	let answer: () => Answer | Promise<Answer> = ACCEPTED;
	/** The saved latency each of those Starts read. */
	const launched: Array<number | undefined> = [];
	const told: string[] = [];
	const removed: string[] = [];
	let running = 0;
	let mostAtOnce = 0;
	const session = owner.createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		setStreamingStatus: (value) => {
			live = value;
		},
		getStreamingStatus: () => live,
		seedLifecycleState: seedStreamLifecycleState,
		setLifecycleState: (state, accepted) =>
			updateStreamLifecycleState(state, false, accepted),
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		admitUpdate: async () => ({ allowed: true }),
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		reportTerminalFailure: reportStartTerminalFailure,
		raiseTerminalNotice: raiseStartTerminalNotice,
	});
	const start = async (): Promise<Answer> => {
		launched.push(getConfig().srt_latency);
		const accepted = streamProfileOf(getConfig());
		running++;
		mostAtOnce = Math.max(mostAtOnce, running);
		try {
			const answered = await answer();
			if (answered.success) recordAcceptedStreamProfile(accepted);
			return answered;
		} finally {
			running--;
		}
	};
	const broadcast = notifications.notificationBroadcast;
	const spies = [
		spyOn(owner, "stopForProfileRestart").mockImplementation(
			session.stopForProfileRestart,
		),
		spyOn(owner, "startStreamSession").mockImplementation(session.start),
		spyOn(owner, "getStreamSessionSnapshot").mockImplementation(
			session.snapshot,
		),
		spyOn(streaming, "getIsStreaming").mockImplementation(() => live),
		spyOn(srtla, "genSrtlaIpList").mockImplementation(() => links),
		// The profile push starts through the barrel, the window and the
		// connection restart through the session module.
		spyOn(streamloop, "start").mockImplementation(start),
		spyOn(runtime, "start").mockImplementation(start),
		spyOn(restoration, "armStreamRestoration").mockImplementation(() => {
			armed = true;
		}),
		spyOn(marker, "readArmedStreamMarker").mockReturnValue(undefined),
		spyOn(marker, "clearArmedStreamMarker").mockImplementation(() => {
			armed = false;
		}),
		spyOn(marker, "holdArmedStreamMarker").mockImplementation(() => () => {
			armed = false;
		}),
		spyOn(notifications, "notificationBroadcast").mockImplementation(
			(...args) => {
				told.push(args[0]);
				return broadcast(...args);
			},
		),
		spyOn(notifications, "notificationRemove").mockImplementation((name) => {
			removed.push(name);
		}),
	];
	let armed = false;
	const refresh = spyOn(
		audio,
		"refreshBluetoothAudioDevices",
	).mockResolvedValue(undefined);
	spies.push(refresh as never);
	reconnecting.resetStreamReconnectForTest();
	wireSetProfile();
	wireActiveProfileReporter();
	configureActiveProfileReporter({ broadcast: () => true });
	const restartDeps = async (
		origin: "ui" | "link-recovery",
	): Promise<ConnectionRestartDeps> => ({
		...(await connectionRestartDeps(origin)),
		generation: () => session.snapshot().generation,
		take: () => ({ generation: session.snapshot().generation }) as never,
	});
	// Built here, so the lazy imports are done before the clock is replaced.
	const deps = {
		tap: await restartDeps("ui"),
		automatic: await restartDeps("link-recovery"),
	};
	await reconnecting.streamReconnect();
	jest.useFakeTimers();
	jest.setSystemTime(1_000_000);
	return {
		session,
		refresh,
		launched,
		told,
		removed,
		mostAtOnce: () => mostAtOnce,
		armed: () => armed,
		state: () => session.snapshot().state,
		keepTrying: async (token: string) =>
			(await reconnecting.streamReconnect()).keepTrying(token),
		window: () => reconnecting.getStreamReconnectStatus(),
		answers: (next: typeof answer) => {
			answer = next;
		},
		setLinks: (next: string[]) => {
			links = next;
		},
		goLive: async () => {
			expect(
				await session.start({ origin: "ui", launch: async () => {} }),
			).toMatchObject({ result: "started" });
		},
		push: (latencyMs: number, commandId: string = crypto.randomUUID()) =>
			handleSetProfile({
				commandId,
				config: {
					presetId: "balanced",
					latencyMs,
					fecEnabled: false,
					recoveryMode: "standard",
				},
			}),
		tap: () => requestConnectionRestart("token", deps.tap),
		automatic: () =>
			createAutoRestart().request(
				session.snapshot().generation,
				deps.automatic,
			),
		dispose: async () => {
			noteOperatorStopIntent();
			await settle();
			reconnecting.resetStreamReconnectForTest();
			jest.useRealTimers();
			for (const spy of spies) spy.mockRestore();
			notifications.notificationRemove("connection_restart_failed");
			notifications.notificationRemove("stream_start_failed");
			resetSetProfile();
			resetActiveProfileReporter();
			resetLifecycleInterlock();
			seedStreamLifecycleState(priorLifecycle);
			setConfigFilePath(priorPath);
			for (const key of Object.keys(getConfig()))
				if (!(key in prior)) Reflect.deleteProperty(getConfig(), key);
			Object.assign(getConfig(), prior);
			await rm(directory, { recursive: true, force: true });
		},
	};
}

describe("a restart whose one Start fails while the stream is still wanted", () => {
	let b: Awaited<ReturnType<typeof box>>;

	beforeEach(async () => {
		b = await box();
		await b.goLive();
	});
	afterEach(() => b.dispose());

	test("a profile push brings the stream back with the new profile", async () => {
		b.answers(NO_ANSWER);
		const ack = await b.push(2500);
		expect(b.launched).toEqual([2500]);
		await pass(20_000);
		b.answers(ACCEPTED);
		await pass(30_000);

		expect(b.state()).toBe("streaming");
		expect(b.launched.at(-1)).toBe(2500);
		expect(b.window()).toBeNull();
		// The push answered while the box was still trying.
		expect(ack).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
	});

	test("a connection restart by tap brings the stream back", async () => {
		b.answers(NO_ANSWER);
		await b.tap().done;
		await pass(20_000);
		b.answers(ACCEPTED);
		await pass(30_000);

		expect(b.state()).toBe("streaming");
		expect(b.window()).toBeNull();
	});

	test("an automatic connection restart with links up brings the stream back", async () => {
		b.answers(NO_ANSWER);
		const asked = b.automatic();
		expect(asked.result).toBe("restarting");
		await asked.done;
		await pass(20_000);
		b.answers(ACCEPTED);
		await pass(30_000);

		expect(b.state()).toBe("streaming");
		expect(b.window()).toBeNull();
	});

	test("the push answers while the window runs, and no failure is told", async () => {
		b.answers(NO_ANSWER);
		expect(await b.push(2500)).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		expect(b.told).toEqual([]);
		expect(b.armed()).toBe(true);
	});

	test("a profile the receiver never answers ends in Keep trying, which still works", async () => {
		b.answers(NO_ANSWER);
		await b.push(2500);
		await pass((WINDOW_S + 5) * 1_000);
		const ended = b.window();
		expect(ended).toMatchObject({ state: "expired", reason: "start_failed" });
		expect(b.told).toEqual(["connection_restart_failed"]);
		expect(b.armed()).toBe(false);
		const tried = b.launched.length;
		await pass(300_000);
		expect(b.launched).toHaveLength(tried);

		b.answers(ACCEPTED);
		if (ended?.state !== "expired") throw new Error("no end state");
		await b.keepTrying(ended.token);
		await settle();
		expect(b.state()).toBe("streaming");
		expect(b.launched.at(-1)).toBe(2500);
		expect(b.window()).toBeNull();
	});

	test.each([
		["while the window waits", 10_500],
		["before its first attempt", 0],
	])("an operator Stop %s ends it for good", async (_name, after) => {
		b.answers(NO_ANSWER);
		await b.push(2500);
		await pass(after);
		const tried = b.launched.length;
		noteOperatorStopIntent();
		b.answers(ACCEPTED);
		await pass(300_000);
		expect(b.window()).toBeNull();
		expect(b.state()).toBe("idle");
		expect(b.launched).toHaveLength(tried);
		expect(b.told).toEqual([]);
	});

	test("an operator Stop while the push's Start still runs opens no window", async () => {
		const held = Promise.withResolvers<void>();
		b.answers(async () => {
			await held.promise;
			return NO_ANSWER();
		});
		const pushing = b.push(2500);
		await settle();
		expect(b.launched).toEqual([2500]);
		const stopping = b.session.stop("operator");
		held.resolve();
		await settle();
		expect(await pushing).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
		await stopping;
		b.answers(ACCEPTED);
		await pass(300_000);
		expect(b.window()).toBeNull();
		expect(b.launched).toEqual([2500]);
		expect(b.told).toEqual([]);
	});

	test("a second push while the window waits: its next attempt uses the newest profile", async () => {
		b.answers(NO_ANSWER);
		await b.push(2500);
		await pass(10_000);
		await b.push(2200);
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		b.answers(ACCEPTED);
		await pass(30_000);
		expect(b.state()).toBe("streaming");
		expect(b.launched.at(-1)).toBe(2200);
		expect(b.mostAtOnce()).toBe(1);
	});

	test("a second push during an attempt cuts it, and the window goes on with the newest profile", async () => {
		b.answers(NO_ANSWER);
		await b.push(2500);
		const held = Promise.withResolvers<void>();
		b.answers(async () => {
			await held.promise;
			return NO_ANSWER();
		});
		await pass(3_000);
		expect(b.launched).toEqual([2500, 2500]);
		const second = b.push(2200);
		await settle();
		b.answers(NO_ANSWER);
		held.resolve();
		expect(await second).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		b.answers(ACCEPTED);
		await pass(30_000);
		expect(b.state()).toBe("streaming");
		expect(b.launched.slice(2).every((latency) => latency === 2200)).toBe(true);
		expect(b.mostAtOnce()).toBe(1);
	});

	test("a second push during the first one's Start: one window, the newest profile", async () => {
		const held = Promise.withResolvers<void>();
		b.answers(async () => {
			await held.promise;
			return NO_ANSWER();
		});
		const first = b.push(2500);
		await settle();
		const second = b.push(2200);
		await settle();
		b.answers(NO_ANSWER);
		held.resolve();
		expect(await first).toMatchObject({ reason: "profile_superseded" });
		expect(await second).toMatchObject({
			reason: "profile_saved_for_next_start",
		});
		b.answers(ACCEPTED);
		await pass(30_000);
		expect(b.state()).toBe("streaming");
		expect(b.launched).toEqual([2500, 2200]);
	});

	test.each([
		["a push", "stream_start_failed"],
		["a tap", "connection_restart_failed"],
	])(
		"%s whose Start fails for a cause on the box is not retried",
		async (how, notice) => {
			b.answers(CAMERA_GONE);
			if (how === "a push")
				expect(await b.push(2500)).toMatchObject({
					status: "unapplied",
					reason: "profile_restart_failed",
				});
			else await b.tap().done;
			expect(b.told).toEqual([notice]);
			expect(b.window()?.state).toBe(how === "a push" ? undefined : "expired");
			const tried = b.launched.length;
			b.answers(ACCEPTED);
			await pass(300_000);
			expect(b.launched).toHaveLength(tried);
		},
	);

	test("with automatic reconnect off, a push fails as before", async () => {
		getConfig().auto_reconnect = false;
		b.answers(NO_ANSWER);
		expect(await b.push(2500)).toMatchObject({
			status: "unapplied",
			reason: "profile_restart_failed",
		});
		expect(b.window()).toBeNull();
		expect(b.told).toEqual(["stream_start_failed"]);
		await pass(300_000);
		expect(b.launched).toEqual([2500]);
	});

	test("a push that finds no link left waits for one", async () => {
		b.setLinks([]);
		b.answers(NO_LINK_LEFT);
		await b.push(2500);
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		expect(b.told).toEqual([]);
	});

	test.each(["a push", "a tap"])(
		"%s that found no link is retried when the link is back before the window opens",
		async (how) => {
			b.setLinks([]);
			b.answers(() => {
				b.setLinks(["192.0.2.1"]);
				return NO_LINK_LEFT();
			});
			if (how === "a push") await b.push(2500);
			else await b.tap().done;
			expect(b.window()).toMatchObject({ state: "reconnecting" });
			expect(b.told).toEqual([]);
			b.answers(ACCEPTED);
			await pass(30_000);
			expect(b.state()).toBe("streaming");
		},
	);

	test("a push without a link whose camera is gone is not retried", async () => {
		b.setLinks([]);
		b.answers(CAMERA_GONE);
		expect(await b.push(2500)).toMatchObject({
			reason: "profile_restart_failed",
		});
		expect(b.window()).toBeNull();
		expect(b.told).toEqual(["stream_start_failed"]);
	});

	test.each([
		["a push", "a refused setting", SETTING_REFUSED],
		["a tap", "a refused setting", SETTING_REFUSED],
		["a push", "a full attempt table", refused("attempt_capacity")],
		["a tap", "a full attempt table", refused("attempt_capacity")],
	] as const)("%s that meets %s is not retried", async (how, _what, answer) => {
		b.answers(answer);
		if (how === "a push") await b.push(2500);
		else await b.tap().done;
		expect(b.window()?.state).toBe(how === "a push" ? undefined : "expired");
		const tried = b.launched.length;
		b.answers(ACCEPTED);
		await pass(300_000);
		expect(b.launched).toHaveLength(tried);
	});

	test.each(["a push", "a tap"])(
		"%s whose receiver name did not resolve is retried",
		async (how) => {
			b.answers(() => ({
				success: false,
				error: "Failed to resolve SRTLA addr relay.example",
				reason: "Failed to resolve SRTLA addr relay.example",
				phase: "params",
			}));
			if (how === "a push") await b.push(2500);
			else await b.tap().done;
			expect(b.window()).toMatchObject({ state: "reconnecting" });
		},
	);

	test("a push takes over a window that retried the stream that ran before", async () => {
		// The engine restarted under the stream; restoration's one try failed.
		await b.session.stop("reconfigure");
		const older: string[] = [];
		await reconnecting.reconnectAfterRestorationFailure(
			{
				start: async () => {
					older.push("tried");
					return { result: "failed" };
				},
				receiver: () => undefined,
				rearm: () => {},
			},
			() => true,
			{ cause: "remote" },
		);
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		// A Start the streamer pressed meanwhile, cut by the push.
		const held = Promise.withResolvers<void>();
		const starting = b.session.start({
			origin: "ui",
			launch: () => held.promise,
		});
		await settle();
		b.answers(NO_ANSWER);
		const pushing = b.push(2500);
		held.resolve();
		await starting;
		await pushing;
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		expect(b.armed()).toBe(true);
		const before = older.length;
		b.answers(ACCEPTED);
		await pass(30_000);
		expect(older).toHaveLength(before);
		expect(b.state()).toBe("streaming");
		expect(b.launched.at(-1)).toBe(2500);
	});

	test.each([
		[
			"the receiver",
			"reconnecting",
			NO_ANSWER,
			[],
			"profile_saved_for_next_start",
		],
		[
			"the box",
			"expired",
			CAMERA_GONE,
			["connection_restart_failed"],
			"profile_restart_failed",
		],
	] as const)(
		"a second push that fails for a cause at %s leaves the window %s",
		async (_where, state, answer, told, reason) => {
			b.answers(NO_ANSWER);
			await b.push(2500);
			b.answers(async () => {
				await held.promise;
				return NO_ANSWER();
			});
			const held = Promise.withResolvers<void>();
			// The streamer's Start, cut by the second push.
			const starting = b.session.start({
				origin: "ui",
				launch: () => held.promise,
			});
			await settle();
			const second = b.push(2200);
			b.answers(answer);
			held.resolve();
			await starting;
			expect(await second).toMatchObject({ status: "unapplied", reason });
			expect(b.window()).toMatchObject({ state });
			expect(b.told).toEqual([...told]);
		},
	);

	test("with automatic reconnect off, a push during Keep trying tells no failure", async () => {
		b.answers(NO_ANSWER);
		await b.push(2500);
		const window = b.window();
		if (window?.state !== "reconnecting") throw new Error("no window");
		await b.keepTrying(window.token);
		getConfig().auto_reconnect = false;
		const held = Promise.withResolvers<void>();
		const starting = b.session.start({
			origin: "ui",
			launch: () => held.promise,
		});
		await settle();
		const pushing = b.push(2200);
		held.resolve();
		await starting;
		await pushing;
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		expect(b.told).toEqual([]);
		b.answers(ACCEPTED);
		await pass(30_000);
		expect(b.state()).toBe("streaming");
		expect(b.launched.at(-1)).toBe(2200);
	});

	test("automatic reconnect switched off while a window waits: a push ends it at once", async () => {
		b.answers(NO_ANSWER);
		await b.push(2500);
		expect(b.armed()).toBe(true);
		getConfig().auto_reconnect = false;
		const held = Promise.withResolvers<void>();
		const starting = b.session.start({
			origin: "ui",
			launch: () => held.promise,
		});
		await settle();
		const pushing = b.push(2200);
		held.resolve();
		await starting;
		expect(await pushing).toMatchObject({
			status: "unapplied",
			reason: "profile_restart_failed",
		});
		// Nothing left for a restarted backend to bring back, before any timer.
		expect(b.window()).toMatchObject({ state: "expired" });
		expect(b.armed()).toBe(false);
		expect(b.told).toEqual(["connection_restart_failed"]);
		const tried = b.launched.length;
		b.answers(ACCEPTED);
		await pass(300_000);
		expect(b.launched).toHaveLength(tried);
	});

	describe.each([
		["before the push", false],
		["while the push stops the attempt", true],
	])("Keep trying pressed %s", (_when, late) => {
		/** A window with automatic reconnect off, its own attempt on its way. */
		async function cutAttempt(pushes: readonly number[]) {
			b.answers(NO_ANSWER);
			await b.push(2500);
			const held = Promise.withResolvers<void>();
			b.answers(async () => {
				await held.promise;
				return NO_ANSWER();
			});
			const press = async () => {
				const window = b.window();
				if (window?.state !== "reconnecting") throw new Error("no window");
				expect(await b.keepTrying(window.token)).toBe("reconnecting");
				getConfig().auto_reconnect = false;
			};
			if (!late) await press();
			await pass(3_000);
			expect(b.launched).toEqual([2500, 2500]);
			const replies: Array<ReturnType<typeof b.push>> = [];
			for (const latency of pushes) {
				replies.push(b.push(latency));
				if (late && replies.length === 1) await press();
				await settle();
			}
			return { held, replies };
		}

		test.each([
			["one push", [2200]],
			["two pushes", [2300, 2200]],
		])("outlives a refusal on the box after %s", async (_name, pushes) => {
			const { held, replies } = await cutAttempt(pushes);
			b.answers(CAMERA_GONE);
			held.resolve();
			const answers = await Promise.all(replies);
			expect(answers.at(-1)).toMatchObject({
				status: "unapplied",
				reason: "profile_saved_for_next_start",
			});
			expect(b.window()).toMatchObject({ state: "reconnecting" });
			expect(b.armed()).toBe(true);
			expect(b.told).toEqual([]);
			b.answers(ACCEPTED);
			await pass(30_000);
			expect(b.state()).toBe("streaming");
			expect(b.launched.at(-1)).toBe(2200);
		});

		test("does not outlive an operator Stop or the next stream", async () => {
			const { held, replies } = await cutAttempt([2200]);
			noteOperatorStopIntent();
			b.answers(CAMERA_GONE);
			held.resolve();
			await Promise.all(replies);
			expect(b.window()).toBeNull();
			await b.goLive();
			expect(await b.push(2300)).toMatchObject({
				reason: "profile_restart_failed",
			});
			expect(b.window()).toBeNull();
			const tried = b.launched.length;
			await pass(300_000);
			expect(b.launched).toHaveLength(tried);
		});

		/** The cut attempt's push went live, and its cleanup is still waiting. */
		async function liveInCleanup() {
			const { held, replies } = await cutAttempt([2300]);
			const cleanup = Promise.withResolvers<void>();
			b.refresh.mockImplementation(() => cleanup.promise);
			b.answers(() => {
				// A save during the Start is what the cleanup refreshes for.
				getConfig().audio_backend = "pipewire";
				return ACCEPTED();
			});
			held.resolve();
			await settle();
			expect(b.state()).toBe("streaming");
			expect(b.launched.at(-1)).toBe(2300);
			expect(b.refresh).toHaveBeenCalledTimes(1);
			return async () => {
				cleanup.resolve();
				await Promise.all(replies);
			};
		}
		async function expectFailedPush(latency: number) {
			expect(await b.push(latency)).toMatchObject({
				status: "unapplied",
				reason: "profile_restart_failed",
			});
			expect(b.window()).toBeNull();
			expect(b.armed()).toBe(false);
			const tried = b.launched.length;
			b.answers(ACCEPTED);
			await pass(300_000);
			expect(b.launched).toHaveLength(tried);
			expect(b.state()).toBe("idle");
		}

		test.each([
			["no answer", NO_ANSWER],
			["a refusal on the box", CAMERA_GONE],
		])(
			"ends when a push goes live, before its cleanup: then %s",
			async (_name, failure) => {
				const finish = await liveInCleanup();
				b.answers(failure);
				await expectFailedPush(2200);
				await finish();
			},
		);

		test("an operator Stop during that cleanup ends it too", async () => {
			const finish = await liveInCleanup();
			noteOperatorStopIntent();
			await b.session.stop("operator");
			expect(b.state()).toBe("idle");
			await b.goLive();
			b.answers(CAMERA_GONE);
			await expectFailedPush(2200);
			await finish();
		});
	});

	test("a push on a stream started after an earlier window ran out opens a fresh one", async () => {
		b.answers(NO_ANSWER);
		await b.tap().done;
		await pass((WINDOW_S + 5) * 1_000);
		expect(b.window()).toMatchObject({ state: "expired" });
		// A Start that is still launching when the push cuts it.
		const held = Promise.withResolvers<void>();
		const starting = b.session.start({
			origin: "ui",
			launch: () => held.promise,
		});
		await settle();
		const pushing = b.push(2500);
		held.resolve();
		await starting;
		await pushing;
		expect(b.window()).toMatchObject({ state: "reconnecting" });
		expect(b.removed).toContain("connection_restart_failed");
		b.answers(ACCEPTED);
		await pass(30_000);
		expect(b.state()).toBe("streaming");
		expect(b.launched.at(-1)).toBe(2500);
	});
});

// The two refusals look alike to everyone above the Start but for `local`.
test.each([
	["a setting it cannot use", "no-such-pipeline", true],
	["a receiver name it cannot resolve", undefined, undefined],
])(
	"a Start refused for %s says whose cause it is",
	async (_name, pipeline, local) => {
		const resolve = spyOn(srtla, "resolveSrtla").mockImplementation(
			async () => {
				throw "Failed to resolve SRTLA addr relay.example";
			},
		);
		const settings = spyOn(streaming, "updateConfig");
		if (pipeline === undefined)
			settings.mockImplementation(
				async () => (await srtla.resolveSrtla("relay.example")) as never,
			);
		try {
			const answer = await runtime.start(
				{ send: () => {}, data: {} } as never,
				pipeline === undefined ? {} : { pipeline },
			);
			expect(answer).toMatchObject({ success: false, phase: "params" });
			expect("local" in answer ? answer.local : undefined).toBe(local);
		} finally {
			settings.mockRestore();
			resolve.mockRestore();
		}
	},
);
