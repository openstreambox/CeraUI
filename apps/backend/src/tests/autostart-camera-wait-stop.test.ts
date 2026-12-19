import { afterEach, describe, expect, spyOn, test } from "bun:test";

// The Start at boot on a box whose camera is not there yet, and an operator
// Stop. Autostart carries the operator's intent from before the control server
// bound (its `current`); the camera wait it may turn into has to respect the
// same intent. These drive the real autoStartStream, a real session owner and
// the real reconnect window; only the engine launch, the config validation and
// what the gateway's log says about the input are stood in for.

import * as recovery from "../modules/streaming/network-input-recovery.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import * as streamloop from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as launcher from "../modules/streaming/streamloop/start-stream.ts";

type Session = ReturnType<typeof orchestrator.createStreamSessionOrchestrator>;
type StartRequest = Parameters<Session["start"]>[0];

/** A box with one link, a saved RTMP input and nothing publishing to it. */
function bootedBeforeTheCamera(
	start: (
		session: Session,
		request: StartRequest,
	) => ReturnType<Session["start"]>,
) {
	const session = orchestrator.createStreamSessionOrchestrator({
		createAttemptId: () => "boot-autostart",
		setStreamingStatus: () => {},
		queryRuntime: async () => "idle",
		stopRuntime: async () => {},
	});
	const validating = Promise.withResolvers<void>();
	const validated = Promise.withResolvers<void>();
	const spies = [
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
		spyOn(streaming, "validateConfig").mockImplementation(async () => {
			validating.resolve();
			await validated.promise;
			return {
				pipeline: {
					source: "rtmp",
					name: "RTMP",
					description: "RTMP",
					hardware: "generic",
					supportsAudio: false,
					supportsResolutionOverride: false,
					supportsFramerateOverride: false,
					audio_kind: "none",
				},
				srtlaAddr: "192.0.2.2",
				srtlaPort: 5000,
				streamid: "test",
			};
		}),
		spyOn(orchestrator, "startStreamSession").mockImplementation((request) =>
			start(session, request),
		),
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue("rtmp"),
		spyOn(recovery, "networkInputPublisherAway").mockReturnValue("empty"),
	];
	// The engine cannot start a pipeline whose input is empty.
	const launch = spyOn(launcher, "startStream").mockResolvedValue({
		success: false,
		phase: "start-rpc",
		failureClass: "engine_internal",
		error: "pipeline did not reach PLAYING",
	} as never);
	// What the gateway's log says after that Start: nothing publishes.
	const reading = spyOn(
		recovery,
		"emptyNetworkInputAfterStart",
	).mockResolvedValue("rtmp");
	wiring.resetStreamReconnectForTest();
	return {
		session,
		launch,
		reading,
		validating: validating.promise,
		validated: () => validated.resolve(),
		restore: () => {
			validated.resolve();
			for (const spy of [...spies, launch, reading]) spy.mockRestore();
		},
	};
}

describe("the Start at boot before the camera, and an operator Stop", () => {
	let restore = () => {};

	afterEach(() => {
		// A Stop ends any window a case left open, with its timers.
		noteOperatorStopIntent();
		wiring.resetStreamReconnectForTest();
		restore();
		restore = () => {};
	});

	test("without a Stop the boot Start waits for the camera", async () => {
		const box = bootedBeforeTheCamera((session, request) =>
			session.start(request),
		);
		restore = box.restore;
		box.validated();

		await autoStartStream();

		expect(box.launch).toHaveBeenCalledTimes(1);
		expect(box.reading).toHaveBeenCalledTimes(1);
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});
	});

	test("a Stop while the wait is open ends it, and the camera's arrival starts nothing", async () => {
		const box = bootedBeforeTheCamera((session, request) =>
			session.start(request),
		);
		restore = box.restore;
		box.validated();
		await autoStartStream();
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});

		expect(await box.session.stop("operator")).toEqual({ result: "stopped" });

		expect(wiring.getStreamReconnectStatus()).toBeNull();
		// The camera starts publishing now.
		expect(wiring.noteInputReturnedForReconnect()).toBe("ignored");
		await new Promise<void>((done) => setImmediate(done));
		expect(box.launch).toHaveBeenCalledTimes(1);
		expect(orchestrator.startStreamSession).toHaveBeenCalledTimes(1);
		expect(box.session.snapshot().state).toBe("idle");
	});

	test("a Stop during boot cancels the Start at admission: no launch, no wait", async () => {
		const box = bootedBeforeTheCamera((session, request) =>
			session.start(request),
		);
		restore = box.restore;

		const boot = autoStartStream();
		await box.validating;
		expect(await box.session.stop("operator")).toEqual({ result: "stopped" });
		box.validated();
		await boot;

		expect(box.launch).not.toHaveBeenCalled();
		expect(box.reading).not.toHaveBeenCalled();
		expect(wiring.getStreamReconnectStatus()).toBeNull();
		expect(box.session.snapshot().state).toBe("idle");
	});

	test("a Stop right after the engine refused the boot Start: the failure stands, no wait", async () => {
		// The Stop lands after the Start ended as failed and before the rule
		// asks about the input: nothing listens for it yet, so only the intent
		// autostart carries from boot can tell.
		const box = bootedBeforeTheCamera(async (session, request) => {
			const ended = await session.start(request);
			noteOperatorStopIntent();
			return ended;
		});
		restore = box.restore;
		box.validated();

		await autoStartStream();

		expect(box.launch).toHaveBeenCalledTimes(1);
		expect(box.reading).not.toHaveBeenCalled();
		expect(wiring.getStreamReconnectStatus()).toBeNull();
		expect(wiring.noteInputReturnedForReconnect()).toBe("ignored");
		await new Promise<void>((done) => setImmediate(done));
		expect(box.launch).toHaveBeenCalledTimes(1);
		expect(orchestrator.startStreamSession).toHaveBeenCalledTimes(1);
	});
});
