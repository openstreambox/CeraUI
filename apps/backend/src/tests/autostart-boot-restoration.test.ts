import { afterEach, describe, expect, spyOn, test } from "bun:test";

// The Start at boot on a real boot. main.ts reads the engine once, hands the
// rest of the boot restoration to a run it does not wait for, lowers the
// modem-replay barrier and only then asks for the Start at boot. The run was
// waiting for that barrier, so its own read of the engine is under way when
// the Start at boot reaches admission. These drive the real barrier, the real
// restoration run, the real autoStartStream and a real session owner in that
// order; only the engine's answer, the config validation and the launch are
// stood in for.

import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../helpers/logger.ts";
import * as config from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import { RESTORATION_BOUND_MS } from "../modules/streaming/armed-stream-marker.ts";
import * as networkInput from "../modules/streaming/network-input-recovery.ts";
import {
	captureOperatorStopIntent,
	noteOperatorStopIntent,
} from "../modules/streaming/operator-stop-intent.ts";
import {
	awaitRecoveryBarrier,
	beginRecoveryBarrier,
	completeRecoveryBarrier,
	isRecoveryPending,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import * as cameraWait from "../modules/streaming/start-without-input.ts";
import {
	getStreamReconnectStatus,
	resetStreamReconnectForTest,
} from "../modules/streaming/stream-reconnect-wiring.ts";
import {
	runStreamRestoration,
	settleStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import {
	reportStartRetry,
	reportStartTerminalFailure,
} from "../modules/streaming/stream-start-retry-reporting.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import type { EngineRuntimeState } from "../modules/streaming/streaming-backend.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import * as streamloop from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as launcher from "../modules/streaming/streamloop/start-stream.ts";
import * as notifications from "../modules/ui/notifications.ts";

const BOOT_ID = "11111111-1111-4111-8111-111111111111";

/** The notice a Start at boot leaves when it was refused and nothing streams. */
const BUSY_NOTICE = {
	type: "error",
	duration: 0,
	persistent: true,
	key: "notifications.streamAutostartBusyFailed",
};

/** The notice a Start at boot leaves when its start failed. */
const FAILED_NOTICE = {
	type: "error",
	duration: 0,
	persistent: true,
	key: "notifications.streamAutostartFailed",
};

const tick = () => new Promise<void>((done) => setImmediate(done));

type Timer = { fn: () => void; delay: number | undefined };

/**
 * A booting box: one link, a saved test pattern. Building it awaits nothing,
 * so a case can register `dispose` before the boot begins.
 */
function bootingBox() {
	const directory = mkdtempSync(join(tmpdir(), "autostart-boot-"));
	const marker = {
		markerPath: join(directory, "armed.json"),
		readBootId: () => BOOT_ID,
		readMarker: (file: string) =>
			existsSync(file) ? readFileSync(file, "utf8") : undefined,
		writeMarker: (file: string, contents: string) =>
			writeFileSync(file, contents),
		removeMarker: (file: string) => rmSync(file, { force: true }),
	};
	// Every read of the engine, in order, answered by the test. Once the box is
	// disposed of, the engine answers idle by itself.
	const queries: PromiseWithResolvers<EngineRuntimeState>[] = [];
	// How each Start that reached the session owner ended.
	const starts: string[] = [];
	const published: string[] = [];
	// What the box began and has to see through before it is taken apart.
	const work: Promise<unknown>[] = [];
	// The stop of a sender the box still runs while its engine is idle.
	let ownSender: PromiseWithResolvers<void> | undefined;
	let live = false;
	let disposed = false;
	let restoreTimers: (() => void) | undefined;
	// Run once, in the turn the session owner's next answer is handed back.
	let onAnswer: (() => void) | undefined;
	const session = orchestrator.createStreamSessionOrchestrator({
		createAttemptId: () => "boot-autostart",
		setStreamingStatus: (value) => {
			live = value;
		},
		getStreamingStatus: () => live,
		queryRuntime: () => {
			const query = Promise.withResolvers<EngineRuntimeState>();
			queries.push(query);
			if (disposed) query.resolve("idle");
			return query.promise;
		},
		stopRuntime: async () => {
			await ownSender?.promise;
			ownSender = undefined;
		},
		ownedSessionRemains: () => ownSender !== undefined,
		awaitRecovery: awaitRecoveryBarrier,
		recoveryPending: isRecoveryPending,
		// What a failed start says, as on the box.
		reportRetry: reportStartRetry,
		reportTerminalFailure: reportStartTerminalFailure,
	});
	const reconcile = spyOn(
		orchestrator,
		"reconcileStreamSession",
	).mockImplementation((current) => session.reconcile(current));
	const launch = spyOn(launcher, "startStream").mockResolvedValue({
		success: true,
	} as never);
	const warned = spyOn(logger, "warn").mockImplementation(() => {});
	const submitted = spyOn(
		orchestrator,
		"startStreamSession",
	).mockImplementation(async (request) => {
		const ended = await session.start(request);
		starts.push(ended.result);
		onAnswer?.();
		onAnswer = undefined;
		return ended;
	});
	// What reaches the page and the device log, recorded and not sent.
	const noticed = spyOn(
		notifications,
		"notificationBroadcast",
	).mockImplementation(() => {});
	const recorded = spyOn(events, "emitEvent").mockImplementation(() => {});
	const spies = [
		reconcile,
		launch,
		warned,
		submitted,
		noticed,
		recorded,
		spyOn(orchestrator, "getStreamSessionSnapshot").mockImplementation(() =>
			session.snapshot(),
		),
		spyOn(streaming, "getIsStreaming").mockImplementation(() => live),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(srtla, "resolveSrtla").mockResolvedValue("192.0.2.2"),
		// The launch's own list of links and its watch on the networks.
		spyOn(preparation, "prepareSrtlaIpAddresses").mockResolvedValue({
			ok: true,
			generation: 1,
			changed: true,
			sidecarPath: "/run/test/map.json",
		}),
		spyOn(streamloop, "followNetworkChanges").mockImplementation(() => {}),
		spyOn(streaming, "validateConfig").mockResolvedValue({
			pipeline: {
				source: "test",
				name: "Test pattern",
				description: "Test pattern",
				hardware: "generic",
				supportsAudio: false,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audio_kind: "none",
			},
			srtlaAddr: "192.0.2.2",
			srtlaPort: 5000,
			streamid: "test",
		}),
	];
	let bootIntent = () => true;
	const begun = <T>(started: Promise<T>): Promise<T> => {
		work.push(started.catch(() => undefined));
		return started;
	};

	return {
		session,
		queries,
		starts,
		/** The results the restoration run of this boot told the operator of. */
		published,
		reconcile,
		launch,
		submitted,
		/**
		 * main.ts, in its order: the barrier goes up before the control server
		 * binds, the intent the Start at boot carries is taken there too, and
		 * the boot's first read of the engine is waited for.
		 */
		boot: async () => {
			resetRecoveryBarrier();
			beginRecoveryBarrier();
			const operator = captureOperatorStopIntent();
			bootIntent = () => !disposed && operator();
			const first = begun(orchestrator.reconcileStreamSession());
			await tick();
			queries[0]?.resolve("idle");
			expect(await first).toBe("idle");
		},
		/** A read of the engine that nobody waits for, like a reconnect's. */
		read: (current?: () => boolean) =>
			begun(orchestrator.reconcileStreamSession(current)),
		/** `void checkAutoStartStream(bootAutostartIntent)` with autostart on. */
		autostart: () => begun(autoStartStream(1, bootIntent)),
		/** What the device logged as a warning, by message. */
		warnings: () => warned.mock.calls.map(([message]) => message),
		/** The notices the Start at boot left on the page: key and persistence. */
		notices: () =>
			noticed.mock.calls
				.filter(([name]) => name === "stream_autostart_failed")
				.map(([, type, , duration, persistent, , , key]) => ({
					type,
					duration,
					persistent,
					key,
				})),
		/** The reasons of the Start at boot's events in the device log. */
		events: () =>
			recorded.mock.calls
				.filter(([code]) => code === "stream_autostart_failed")
				.map(([, params]) => params),
		/** What the notice of the Start at boot carries for the page's words. */
		noticeParams: () =>
			noticed.mock.calls
				.filter(([name]) => name === "stream_autostart_failed")
				.map(([, , , , , , , , params]) => params),
		/** The names of every notice raised, the session's own among them. */
		noticeNames: () => noticed.mock.calls.map(([name]) => name),
		/** The codes of every event recorded, the session's own among them. */
		eventCodes: () => recorded.mock.calls.map(([code]) => code),
		/** Runs `run` in the turn the session owner hands back its next answer. */
		whenAnswered: (run: () => void) => {
			onAnswer = run;
		},
		/**
		 * The box still runs a sender of its own, and stopping it takes until
		 * the case says so.
		 */
		ownSenderRemains: () => {
			ownSender = Promise.withResolvers<void>();
			return ownSender;
		},
		/** `void runStreamRestoration()`, with every default but the marker's files. */
		restoration: () =>
			begun(runStreamRestoration({ marker, publish: () => {} })),
		/**
		 * The same run on a box whose backend restarted while it was live: the
		 * marker is this boot's. Its launch goes through the real session owner
		 * after the preparation a real launch does first, which `prepared`
		 * stands for.
		 */
		restorationOfThisBoot: (
			launched: () => void | Promise<void>,
			prepared: () => Promise<void> = tick,
		) => {
			writeFileSync(
				marker.markerPath,
				JSON.stringify({
					armedAt: 1,
					bootId: BOOT_ID,
					config: { pipeline: "test" },
				}),
			);
			return begun(
				runStreamRestoration({
					marker,
					publish: (outcome) => published.push(outcome.result),
					launch: async (_config, current) => {
						await prepared();
						if (disposed || !current())
							return { ok: false, reason: "start_cancelled" };
						const ended = await orchestrator.startStreamSession({
							origin: "restoration",
							launch: async () => {
								await launched();
							},
						});
						if (ended.result === "started") return { ok: true };
						return {
							ok: false,
							reason: ended.result === "busy" ? "start_busy" : "start_failed",
						};
					},
				}),
			);
		},
		/**
		 * Records every timer instead of arming it, so a case decides when a
		 * wait's limit is reached.
		 */
		holdTimers: (): Timer[] => {
			const scheduled: Timer[] = [];
			const original = globalThis.setTimeout;
			globalThis.setTimeout = ((fn: () => void, delay?: number) => {
				scheduled.push({ fn, delay });
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}) as typeof globalThis.setTimeout;
			restoreTimers = () => {
				globalThis.setTimeout = original;
			};
			return scheduled;
		},
		/**
		 * Ends what the case left running and only then takes the stand-ins
		 * away: the Start at boot loses its intent, the barrier lowers, the
		 * engine answers idle, and everything begun is seen through.
		 */
		dispose: async () => {
			try {
				disposed = true;
				restoreTimers?.();
				resetRecoveryBarrier();
				ownSender?.resolve();
				for (const query of queries) query.resolve("idle");
				await Promise.all(work);
				await settleStreamRestoration();
			} finally {
				for (const spy of spies) spy.mockRestore();
				rmSync(directory, { recursive: true, force: true });
			}
		},
	};
}

describe("the Start at boot and the boot restoration's read of the engine", () => {
	let box: ReturnType<typeof bootingBox> | undefined;

	/** Registered for cleanup before anything is awaited. */
	const booted = async () => {
		const made = bootingBox();
		box = made;
		await made.boot();
		return made;
	};

	afterEach(async () => {
		const made = box;
		box = undefined;
		await made?.dispose();
	});

	test("the restoration run reads the engine again as soon as the barrier lowers", async () => {
		const box = await booted();
		const restoring = box.restoration();
		await tick();
		// Held by the barrier: nothing has asked the engine a second time.
		expect(box.reconcile).toHaveBeenCalledTimes(1);

		// Nothing but the restoration run is waiting when the replay finishes.
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();

		expect(box.reconcile).toHaveBeenCalledTimes(2);
		expect(box.queries).toHaveLength(2);
		expect(box.session.snapshot().state).toBe("reconciling");

		box.queries[1]?.resolve("idle");
		expect(await restoring).toEqual({ result: "blocked", reason: "no_marker" });
		expect(box.session.snapshot().state).toBe("idle");
	});

	test("the Start at boot asked during that read starts the stream once it has settled", async () => {
		const box = await booted();
		const restoring = box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		expect(box.session.snapshot().state).toBe("reconciling");

		// main.ts asks for the Start at boot with the barrier already lowered.
		const boot = box.autostart();
		await tick();
		expect(box.launch).not.toHaveBeenCalled();

		// The engine answers the restoration run: nothing is streaming.
		box.queries[1]?.resolve("idle");
		await restoring;
		await boot;

		expect(box.starts).toEqual(["started"]);
		expect(box.launch).toHaveBeenCalledTimes(1);
		expect(box.session.snapshot().state).toBe("streaming");
	});

	test("a read of the engine that is not the restoration's is waited for too", async () => {
		// The engine became reachable after the backend: its reconnect reads the
		// engine on its own, before it starts any restoration run.
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = box.read();
		await tick();
		expect(box.session.snapshot().state).toBe("reconciling");

		const boot = box.autostart();
		await tick();
		// Asked, and held at admission.
		expect(box.submitted).toHaveBeenCalledTimes(1);
		expect(box.starts).toEqual([]);

		box.queries[1]?.resolve("idle");
		await reconnect;
		await boot;

		expect(box.starts).toEqual(["started"]);
		expect(box.launch).toHaveBeenCalledTimes(1);
	});

	test("a read that was superseded and never answers does not hold the Start at boot", async () => {
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		// The connection that asked is gone before the engine answered it.
		let connected = true;
		void box.read(() => connected);
		await tick();
		connected = false;
		// The next connection asks again.
		const reconnect = box.read();
		await tick();
		expect(box.queries).toHaveLength(3);

		const boot = box.autostart();
		await tick();
		expect(box.starts).toEqual([]);

		// Only the second read is answered. The first stays open.
		box.queries[2]?.resolve("idle");
		await reconnect;
		await boot;

		expect(box.starts).toEqual(["started"]);
		expect(box.launch).toHaveBeenCalledTimes(1);
	});

	test("a stream the read finds running is not started a second time", async () => {
		const box = await booted();
		const restoring = box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const boot = box.autostart();
		await tick();

		// The engine kept the stream through the backend's restart.
		box.queries[1]?.resolve("streaming");
		expect(await restoring).toEqual({ result: "adopted" });
		await boot;

		// The Start at boot saw the stream and never asked for one.
		expect(box.submitted).not.toHaveBeenCalled();
		expect(box.starts).toEqual([]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.session.snapshot().state).toBe("streaming");
		expect(box.notices()).toEqual([]);
		expect(box.events()).toEqual([]);
	});

	test("a stream the read finds running refuses a Start at boot that waited at admission", async () => {
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = box.read();
		await tick();
		let launches = 0;
		const asked = box.session.start({
			origin: "autostart",
			launch: async () => {
				launches++;
			},
		});
		let answered = false;
		void asked.then(() => {
			answered = true;
		});
		await tick();
		// Not refused on sight: it is held until the read has an answer.
		expect(answered).toBe(false);

		box.queries[1]?.resolve("streaming");
		await reconnect;

		expect((await asked).result).toBe("busy");
		expect(launches).toBe(0);
		expect(box.session.snapshot().state).toBe("streaming");
	});

	test("a read that has to stop the box's own sender holds the Start at boot until that has settled", async () => {
		const box = await booted();
		const sender = box.ownSenderRemains();
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = box.read();
		await tick();
		const boot = box.autostart();
		await tick();

		// The engine is idle, and the read goes on to stop what the box runs.
		box.queries[1]?.resolve("idle");
		await tick();
		expect(box.session.snapshot().state).toBe("reconciling");
		expect(box.starts).toEqual([]);

		sender.resolve();
		expect(await reconnect).toBe("idle");
		await boot;

		expect(box.starts).toEqual(["started"]);
		expect(box.launch).toHaveBeenCalledTimes(1);
	});

	test("a stream the restoration brings back is its launch alone, and is not refused", async () => {
		const box = await booted();
		let restored = 0;
		const restoring = box.restorationOfThisBoot(() => {
			restored++;
		});
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const boot = box.autostart();
		await tick();

		// The engine lost the stream: the run restores it.
		box.queries[1]?.resolve("idle");
		expect(await restoring).toMatchObject({ result: "recovered" });
		await boot;

		expect(restored).toBe(1);
		// The one Start that reached the session is the run's.
		expect(box.submitted).toHaveBeenCalledTimes(1);
		expect(box.starts).toEqual(["started"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.session.snapshot().state).toBe("streaming");
	});

	test("an operator Stop during the wait wins, whatever the engine then says", async () => {
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = box.read();
		await tick();
		const boot = box.autostart();
		await tick();

		noteOperatorStopIntent();
		box.queries[1]?.resolve("idle");
		await reconnect;
		await boot;

		expect(box.starts).toEqual(["cancelled"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.notices()).toEqual([]);
		expect(box.events()).toEqual([]);
	});

	test("an operator Stop while the restoration is waited for ends the Start at boot before it asks", async () => {
		const box = await booted();
		const restoring = box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const boot = box.autostart();
		await tick();

		noteOperatorStopIntent();
		box.queries[1]?.resolve("idle");
		await restoring;
		await boot;

		expect(box.submitted).not.toHaveBeenCalled();
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.notices()).toEqual([]);
		expect(box.events()).toEqual([]);
	});

	test("an engine that does not answer holds the Start at boot until the limit, then it is refused once", async () => {
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		void box.read();
		await tick();
		const timers = box.holdTimers();

		// The second read is never answered.
		const boot = box.autostart();
		await tick();

		// Held at admission by one timer, the wait's limit.
		expect(box.submitted).toHaveBeenCalledTimes(1);
		expect(box.starts).toEqual([]);
		expect(timers.map(({ delay }) => delay)).toEqual([
			orchestrator.RECONCILE_WAIT_MS,
		]);
		expect(box.warnings()).toEqual([]);

		// The limit is reached.
		timers[0]?.fn();
		await boot;

		expect(box.starts).toEqual(["busy"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.warnings()).toEqual([
			"start at boot stopped waiting for the engine to say what it runs",
		]);
		// Nothing is streaming and nothing will: the page and the device log say
		// so, once, and the notice stays for whoever opens the page later.
		expect(box.session.snapshot().state).toBe("reconciling");
		expect(box.notices()).toEqual([BUSY_NOTICE]);
		expect(box.events()).toEqual([{ reason: "session_busy" }]);
		// Asked once: no timer is left to ask again, and nothing does when the
		// engine answers after all.
		expect(timers).toHaveLength(1);
		box.queries[1]?.resolve("idle");
		await tick();
		expect(timers).toHaveLength(1);
		expect(box.submitted).toHaveBeenCalledTimes(1);
		expect(box.starts).toEqual(["busy"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.notices()).toHaveLength(1);
		expect(box.events()).toHaveLength(1);
	});

	test("a restoration run that does not settle holds the Start at boot until its limit", async () => {
		const box = await booted();
		void box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const timers = box.holdTimers();

		// The run's read of the engine is never answered.
		const boot = box.autostart();
		await tick();

		// Held before it asks, by one timer: the limit of the wait for the run.
		expect(box.submitted).not.toHaveBeenCalled();
		expect(timers.map(({ delay }) => delay)).toEqual([RESTORATION_BOUND_MS]);
		expect(box.warnings()).toEqual([]);

		// That limit is reached: the Start at boot goes on to admission, where
		// the run's read is still under way.
		timers[0]?.fn();
		await tick();
		expect(box.warnings()).toEqual([
			"autostart stopped waiting for the stream restoration",
		]);
		expect(box.submitted).toHaveBeenCalledTimes(1);
		expect(box.starts).toEqual([]);
		expect(timers.map(({ delay }) => delay)).toEqual([
			RESTORATION_BOUND_MS,
			orchestrator.RECONCILE_WAIT_MS,
		]);

		expect(box.notices()).toEqual([]);

		timers[1]?.fn();
		await boot;

		expect(box.starts).toEqual(["busy"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(timers).toHaveLength(2);
		expect(box.notices()).toEqual([BUSY_NOTICE]);
		expect(box.events()).toEqual([{ reason: "session_busy" }]);
	});

	test("a Start at boot refused because a read found the stream running leaves no notice", async () => {
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = box.read();
		await tick();
		const boot = box.autostart();
		await tick();
		// Asked, and held at admission.
		expect(box.submitted).toHaveBeenCalledTimes(1);

		// The engine kept the stream through the backend's restart.
		box.queries[1]?.resolve("streaming");
		await reconnect;
		await boot;

		// Refused, and rightly: the box is on air.
		expect(box.starts).toEqual(["busy"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.session.snapshot().state).toBe("streaming");
		expect(box.notices()).toEqual([]);
		expect(box.events()).toEqual([]);
	});

	test("a Start at boot refused because the restoration is starting the stream leaves no notice", async () => {
		const box = await booted();
		// The run's launch takes longer than the Start at boot waits for the run.
		const launching = Promise.withResolvers<void>();
		const restoring = box.restorationOfThisBoot(() => launching.promise);
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		box.queries[1]?.resolve("idle");
		await tick();
		await tick();
		try {
			expect(box.session.snapshot().state).toBe("starting");

			const timers = box.holdTimers();
			const boot = box.autostart();
			await tick();
			expect(timers.map(({ delay }) => delay)).toEqual([RESTORATION_BOUND_MS]);
			timers[0]?.fn();
			await boot;

			// The session is the run's: its stream is on its way.
			expect(box.starts).toEqual(["busy"]);
			expect(box.launch).not.toHaveBeenCalled();
			expect(box.session.snapshot().state).toBe("starting");
			expect(box.notices()).toEqual([]);
			expect(box.events()).toEqual([]);
		} finally {
			// The teardown waits for the run: a case that failed above must not
			// leave its launch open, or the stand-ins outlive the case.
			launching.resolve();
		}
		expect(await restoring).toMatchObject({ result: "recovered" });
		expect(box.starts).toEqual(["busy", "started"]);
	});

	test("a restoration run whose launch is refused because the Start at boot has the stream ends as adopted", async () => {
		const box = await booted();
		const timers = box.holdTimers();
		let boot: Promise<void> | undefined;
		// The run's launch takes longer to prepare than the Start at boot waits
		// for the run: the Start at boot goes on and starts the stream first.
		const restoring = box.restorationOfThisBoot(
			() => {},
			async () => {
				boot = box.autostart();
				await tick();
				expect(timers.map(({ delay }) => delay)).toEqual([
					RESTORATION_BOUND_MS,
				]);
				timers[0]?.fn();
				await boot;
			},
		);
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		box.queries[1]?.resolve("idle");

		expect(await restoring).toEqual({ result: "adopted" });
		expect(box.starts).toEqual(["started", "busy"]);
		expect(box.launch).toHaveBeenCalledTimes(1);
		expect(box.session.snapshot().state).toBe("streaming");
		// Nobody is told of a failure: not by the run, not by the Start at boot.
		expect(box.published).toEqual([]);
		expect(box.notices()).toEqual([]);
		expect(box.events()).toEqual([]);
	});

	test("an operator Stop that comes with the refusal leaves no notice", async () => {
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		void box.read();
		await tick();
		const timers = box.holdTimers();
		const boot = box.autostart();
		await tick();

		// The limit is reached, and Stop is pressed as the answer comes back.
		box.whenAnswered(noteOperatorStopIntent);
		timers[0]?.fn();
		await boot;

		expect(box.starts).toEqual(["busy"]);
		expect(box.session.snapshot().state).toBe("reconciling");
		// A Stop is not a failure.
		expect(box.notices()).toEqual([]);
		expect(box.events()).toEqual([]);
	});

	test("a wait that ends at its limit leaves the Start at boot to the state it finds", async () => {
		const box = await booted();
		void box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const timers = box.holdTimers();
		const boot = box.autostart();
		await tick();

		// The engine answers just as the wait for the run gives up.
		timers[0]?.fn();
		box.queries[1]?.resolve("idle");
		await boot;

		expect(box.warnings()).toEqual([
			"autostart stopped waiting for the stream restoration",
		]);
		expect(box.starts).toEqual(["started"]);
		expect(box.launch).toHaveBeenCalledTimes(1);
	});

	test("a Start from the page during the read is still refused as busy", async () => {
		const box = await booted();
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = box.read();
		await tick();
		let launches = 0;

		const pressed = await box.session.start({
			origin: "ui",
			launch: async () => {
				launches++;
			},
		});

		expect(pressed.result).toBe("busy");
		expect(launches).toBe(0);
		box.queries[1]?.resolve("idle");
		await reconnect;
	});
});

describe("a Start at boot whose start fails", () => {
	let box: ReturnType<typeof bootingBox> | undefined;

	afterEach(async () => {
		await box?.dispose();
		box = undefined;
	});

	async function booted() {
		box = bootingBox();
		await box.boot();
		expect(completeRecoveryBarrier()).toBe(true);
		return box;
	}

	test("leaves one notice that stays and one event, and no start notice beside it", async () => {
		const box = await booted();
		// With automatic reconnect on, this Start is tried again first
		// (autostart-late-link.test.ts).
		const saved = spyOn(config, "getConfig").mockReturnValue({
			...config.getConfig(),
			auto_reconnect: false,
		});
		box.launch.mockResolvedValueOnce({
			success: false,
			phase: "start-rpc",
			failureClass: "receiver_unreachable",
			error: "receiver",
		} as never);

		try {
			await box.autostart();
		} finally {
			saved.mockRestore();
			resetStreamReconnectForTest();
		}

		expect(box.starts).toEqual(["failed"]);
		// The page: the box tried by itself, and why, kept for whoever comes.
		expect(box.notices()).toEqual([FAILED_NOTICE]);
		expect(box.noticeParams()).toEqual([
			{
				phase: "start-rpc",
				class: "receiver_unreachable",
				retryState: "not_retriable",
			},
		]);
		// The session's own notice of a failed start is not raised beside it.
		expect(box.noticeNames()).toEqual(["stream_autostart_failed"]);
		// The device log keeps the start's own event and gains the boot's.
		expect(box.events()).toEqual([{ reason: "receiver_unreachable" }]);
		expect(box.eventCodes()).toEqual([
			"stream_start_failed",
			"stream_autostart_failed",
		]);
	});

	test("an invalid configuration is told as the box's own try, in the failure's words", async () => {
		const box = await booted();
		const validate = spyOn(streaming, "validateConfig").mockRejectedValueOnce(
			new Error("invalid"),
		);
		const logged = spyOn(logger, "error").mockImplementation(() => {});
		try {
			await box.autostart();
		} finally {
			validate.mockRestore();
			logged.mockRestore();
		}

		// The check is the admitted Start's own: it is submitted, and fails
		// before anything is launched.
		expect(box.starts).toEqual(["failed"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.notices()).toEqual([FAILED_NOTICE]);
		expect(box.noticeParams()).toEqual([
			{ phase: "params", class: "start_invalid", retryState: "not_retriable" },
		]);
		expect(box.events()).toEqual([{ reason: "start_invalid" }]);
	});

	test("carries the capture cause, which names what to do", async () => {
		const box = await booted();
		box.launch.mockRejectedValueOnce(
			new StreamStartFailure({
				...typedStartFailure(
					"boot-autostart",
					"start-rpc",
					"capture_source_unavailable",
				),
				captureCause: "no_signal",
			}),
		);

		await box.autostart();

		expect(box.notices()).toEqual([FAILED_NOTICE]);
		expect(box.noticeParams()).toEqual([
			{
				phase: "start-rpc",
				class: "capture_source_unavailable",
				captureCause: "no_signal",
				retryState: "not_retriable",
			},
		]);
		expect(box.events()).toEqual([{ reason: "capture_source_unavailable" }]);
	});

	test("says nothing when an operator Stop comes with the failure", async () => {
		const box = await booted();
		box.launch.mockResolvedValueOnce({
			success: false,
			phase: "start-rpc",
			failureClass: "start_invalid",
			error: "invalid",
		} as never);
		box.whenAnswered(noteOperatorStopIntent);

		await box.autostart();

		expect(box.starts).toEqual(["failed"]);
		// A Stop is not a failure.
		expect(box.notices()).toEqual([]);
		expect(box.events()).toEqual([]);
	});

	test("says nothing while the wait for the camera is open", async () => {
		const box = await booted();
		// The engine failed with nothing on the network input: the reconnect
		// window waits for the camera, and speaks for itself.
		const waits = spyOn(
			cameraWait,
			"startWaitsForNetworkInput",
		).mockResolvedValue("rtmp");
		try {
			box.launch.mockResolvedValueOnce({
				success: false,
				phase: "start-rpc",
				failureClass: "engine_internal",
				error: "no input",
			} as never);

			await box.autostart();

			expect(waits).toHaveBeenCalledTimes(1);
			expect(box.starts).toEqual(["failed"]);
			expect(box.noticeNames()).toEqual([]);
			expect(box.events()).toEqual([]);
		} finally {
			waits.mockRestore();
		}
	});

	test.each(["rtmp", "srt", undefined] as const)(
		"reports only confirmed empty input with reconnect off (%s)",
		async (input) => {
			const box = await booted();
			const saved = spyOn(config, "getConfig").mockReturnValue({
				...config.getConfig(),
				pipeline: input ?? "rtmp",
				auto_reconnect: false,
			});
			const empty = spyOn(
				networkInput,
				"emptyNetworkInputAfterStart",
			).mockResolvedValue(input);
			box.launch.mockResolvedValueOnce({
				success: false,
				phase: "start-rpc",
				failureClass: "engine_internal",
				error: "engine diagnostic",
			} as never);
			try {
				await box.autostart();

				expect(empty).toHaveBeenCalledWith(input ?? "rtmp");
				expect(getStreamReconnectStatus()).toBeNull();
				expect(box.noticeNames()).toEqual(["stream_autostart_failed"]);
				expect(box.events()).toEqual([
					{
						reason:
							input === undefined ? "engine_internal" : "network_input_empty",
					},
				]);
				if (input !== undefined) {
					expect(box.notices()).toEqual([
						{
							...FAILED_NOTICE,
							key: "notifications.streamAutostartNoInput",
						},
					]);
					expect(box.noticeParams()).toEqual([
						{ protocol: input.toUpperCase() },
					]);
				} else {
					expect(box.notices()).toEqual([FAILED_NOTICE]);
				}
			} finally {
				saved.mockRestore();
				empty.mockRestore();
				resetStreamReconnectForTest();
			}
		},
	);

	test("Apply switches HDMI to empty RTMP during admission", async () => {
		const box = await booted();
		const saved = config.getConfig();
		// HDMI while the boot decides to start; RTMP once the Start is
		// submitted, before the session reads the settings it launches.
		const spies = [
			spyOn(config, "getConfig").mockImplementation(() => ({
				...saved,
				pipeline: box.submitted.mock.calls.length === 0 ? "hdmi" : "rtmp",
				auto_reconnect: false,
			})),
		];
		const empty = spyOn(
			networkInput,
			"emptyNetworkInputAfterStart",
		).mockImplementation(async (pipeline) =>
			pipeline === "rtmp" ? "rtmp" : undefined,
		);
		box.launch.mockResolvedValueOnce({
			success: false,
			phase: "start-rpc",
			failureClass: "engine_internal",
			error: "engine diagnostic",
		} as never);
		try {
			await box.autostart();

			// The camera read is the launched pipeline's, not the one seen
			// before admission.
			expect(empty).toHaveBeenCalledTimes(1);
			expect(empty).toHaveBeenCalledWith("rtmp");
			expect(box.events()).toEqual([{ reason: "network_input_empty" }]);
			expect(box.notices()).toEqual([
				{ ...FAILED_NOTICE, key: "notifications.streamAutostartNoInput" },
			]);
			expect(box.noticeParams()).toEqual([{ protocol: "RTMP" }]);
		} finally {
			for (const spy of spies) spy.mockRestore();
			empty.mockRestore();
			resetStreamReconnectForTest();
		}
	});

	test.each([
		["turns on", false, true, false],
		["turns off", true, false, false],
		["stays off and a Stop comes first", false, false, true],
	] as const)(
		"settles a boot camera check when reconnect %s during the read",
		async (_case, before, after, stop) => {
			const box = await booted();
			const saved = config.getConfig();
			let enabled = before;
			const reading = Promise.withResolvers<void>();
			const publisher = Promise.withResolvers<"rtmp">();
			const spies = [
				spyOn(config, "getConfig").mockImplementation(() => ({
					...saved,
					pipeline: "rtmp",
					auto_reconnect: enabled,
				})),
				spyOn(networkInput, "networkInputOfPipeline").mockReturnValue("rtmp"),
				spyOn(networkInput, "networkInputPublisherAway").mockReturnValue(
					"empty",
				),
			];
			const read = spyOn(
				networkInput,
				"emptyNetworkInputAfterStart",
			).mockImplementation(() => {
				reading.resolve();
				return publisher.promise;
			});
			const diagnostic = spyOn(logger, "error").mockImplementation(() => {});
			box.launch.mockResolvedValueOnce({
				success: false,
				phase: "start-rpc",
				failureClass: "engine_internal",
				error: "engine diagnostic",
			} as never);
			const boot = box.autostart();
			try {
				await Promise.race([reading.promise, boot]);
				expect(read).toHaveBeenCalledTimes(1);
				enabled = after;
				if (stop) noteOperatorStopIntent();
				publisher.resolve("rtmp");
				await boot;

				expect(diagnostic).toHaveBeenCalledWith(
					"stream start failed",
					expect.objectContaining({ code: "engine diagnostic" }),
				);
				if (after) {
					expect(getStreamReconnectStatus()).toMatchObject({
						state: "reconnecting",
					});
					expect(box.notices()).toEqual([]);
					expect(box.events()).toEqual([]);
				} else {
					expect(getStreamReconnectStatus()).toBeNull();
					expect(box.noticeParams()).toEqual(
						stop ? [] : [{ protocol: "RTMP" }],
					);
					expect(box.events()).toEqual(
						stop ? [] : [{ reason: "network_input_empty" }],
					);
				}
			} finally {
				publisher.resolve("rtmp");
				await boot.catch(() => undefined);
				resetStreamReconnectForTest();
				for (const spy of [...spies, read, diagnostic]) spy.mockRestore();
			}
		},
	);

	test("a Start from the page that fails keeps its own notice, and leaves none of the boot's", async () => {
		const box = await booted();

		const pressed = await orchestrator.startStreamSession({
			origin: "ui",
			launch: async ({ attemptId }) => {
				throw new StreamStartFailure(
					typedStartFailure(attemptId, "start-rpc", "start_invalid"),
				);
			},
		});

		expect(pressed.result).toBe("failed");
		expect(box.noticeNames()).toEqual(["stream_start_failed"]);
		expect(box.events()).toEqual([]);
	});
});
