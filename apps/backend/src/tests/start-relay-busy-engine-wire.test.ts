/*
  Two failed Starts are worth another try: a relay that still holds the session
  of a stream that ended seconds ago (SRT reject 1000), and a camera that is
  busy for a moment. The bounded retry has to work with an engine that takes
  attempt-scoped Starts, which is every engine the box ships with. Real
  `startStream`, backend and session over a real engine socket; the engine and
  the sender are stand-ins.
*/

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	onTestFinished,
	test,
} from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CerastreamClient, connect } from "@ceraui/cerastream";
import type { LifecycleState } from "@ceraui/rpc/schemas";

import type { RuntimeConfig } from "../helpers/config-schemas.ts";
import { getConfig } from "../modules/config.ts";
import { setup } from "../modules/setup.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import type { Pipeline } from "../modules/streaming/pipelines.ts";
import { setPreviewEncodeReplayTransport } from "../modules/streaming/preview-encode-replay.ts";
import {
	createRelayRefusals,
	recentRelaySession,
	relaySessionKey,
} from "../modules/streaming/recent-relay-session.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestrator,
} from "../modules/streaming/stream-session-orchestrator.ts";
import type { StreamingProcess } from "../modules/streaming/streamloop/process-runner.ts";
import {
	setStartStreamDepsForTest,
	startStream,
} from "../modules/streaming/streamloop/start-stream.ts";
import {
	authorityEnginePeer,
	type StartRefusal,
} from "./helpers/authority-engine-peer.ts";

const TURNED_AWAY: StartRefusal = {
	code: "cerastream.internal",
	message:
		"internal engine error: transport connect: SRT connect failed (reason 1000)",
};
const NO_ANSWER: StartRefusal = {
	code: "cerastream.internal",
	message:
		"internal engine error: transport connect: SRT connect failed (reason 16)",
};
const CAMERA_BUSY: StartRefusal = {
	code: "cerastream.params.invalid",
	message: "invalid params: capture-source-unavailable",
	data: { capture_causes: [{ device: "/dev/video0", cause: "device_busy" }] },
};
const RELAY = { host: "192.0.2.10", port: 5000 };
const OTHER_RELAY = { host: "192.0.2.30", port: 5000 };
/** The waits a busy relay gets; the first one of any other retry is as long. */
const BUSY_WAITS_MS = [2000, 4000, 8000];

const fakeSender = {
	proc: { exited: new Promise<number>(() => {}) },
	spawnfile: "srtla_send",
	exitListeners: [],
} as unknown as StreamingProcess;

const pipeline = {
	source: "hdmi",
	name: "Test HDMI",
	hardware: "rk3588",
	description: "test pipeline",
	supportsAudio: false,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	audio_kind: "none",
} as Pipeline;

let tempDir = "";
let savedIps: string | undefined;
let savedConfig: RuntimeConfig;

beforeAll(() => {
	tempDir = mkdtempSync(join(tmpdir(), "relay-busy-wire-"));
	const ips = join(tempDir, "ips");
	writeFileSync(ips, "192.0.2.20\n");
	savedIps = setup.ips_file;
	setup.ips_file = ips;
});

afterAll(() => {
	setup.ips_file = savedIps;
	rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
	savedConfig = { ...getConfig() };
	Object.assign(getConfig(), {
		asrc: "No audio",
		max_br: 8000,
		pipeline: "hdmi",
	});
	setPreviewEncodeReplayTransport(async () => {});
});

afterEach(() => {
	const config = getConfig();
	for (const key of Object.keys(config))
		delete (config as Record<string, unknown>)[key];
	Object.assign(config, savedConfig);
	setPreviewEncodeReplayTransport(null);
	setStartStreamDepsForTest(null);
});

/** One box: its session, the engine it dials and the waits before each retry. */
async function box() {
	const engine = await authorityEnginePeer();
	const clients: CerastreamClient[] = [];
	const waits: number[] = [];
	const heldWaits: Array<() => void> = [];
	const states: LifecycleState[] = [];
	let holding = false;
	let onWait: ((ms: number) => void) | undefined;
	let session!: StreamSessionOrchestrator;
	const backend = new CerastreamBackend({
		connectOptions: { socketPath: engine.path },
		connect: async (options) => {
			const client = await connect({ ...options, socketPath: engine.path });
			clients.push(client);
			return client;
		},
		getConfig,
		onEngineStatus: (event, current) => {
			if (current()) session.noteEngineStatus(event);
		},
		onConfigChangePhase: () => undefined,
		onSessionConnectionLost: () => undefined,
	});
	onTestFinished(async () => {
		for (const client of clients) await client.close();
	});
	setStartStreamDepsForTest({
		getStreamingBackend: () => ({
			setBitrate: () => undefined,
			start: (...args) => backend.start(...args),
		}),
		spawnStreamingLoop: () => fakeSender,
		startLinkTelemetry: () => {},
		stopLinkTelemetry: () => {},
		stopProcessAndWait: async () => {},
		relayRefusals: createRelayRefusals(),
	});
	session = createStreamSessionOrchestrator({
		createAttemptId: () => "att_ui_1",
		initialLiveness: () => "idle",
		setStreamingStatus: () => undefined,
		markStreamingForOta: () => undefined,
		unmarkStreamingForOta: () => undefined,
		setLifecycleState: (state) => {
			states.push(state);
		},
		queryRuntime: () => backend.reconcileRuntimeState(),
		stopRuntime: async (_generation, _confirmUnknown, request = {}) => {
			await backend.settleStop(request, async () => undefined);
		},
		streamAuthority: () => backend.authorityPeer(),
		stopTarget: () => backend.stopTarget(),
		upgradeStop: (deadline) => backend.upgradeBoundStop(deadline),
		scheduleTimeout: (fire, ms) => {
			if (!BUSY_WAITS_MS.includes(ms)) return setTimeout(fire, ms);
			waits.push(ms);
			onWait?.(ms);
			if (holding) {
				heldWaits.push(fire);
				return setTimeout(() => undefined, 0);
			}
			return setTimeout(fire, 0);
		},
	});
	return {
		engine,
		session,
		states,
		waits,
		/** Keep the next retry wait running; settles once it has begun. */
		holdWait: () => {
			holding = true;
			return new Promise<void>((resolve) => {
				onWait = () => resolve();
			});
		},
		heldWaits,
		/** Runs before each retry, with the wait it had. */
		beforeRetry: (run: (ms: number) => void) => {
			onWait = run;
		},
		start: (streamid: string, relay = RELAY) =>
			session.start({
				origin: "ui",
				launch: async () => {
					const result = await startStream(
						pipeline,
						relay.host,
						relay.port,
						streamid,
						{},
						"att_ui_1",
						undefined,
						acceptStartAudio(),
					);
					if (!result.success) throw new Error(result.error);
				},
			}),
		/** What the session settles on once nothing is in flight any more. */
		settled: async () => {
			for (let i = 0; i < 400; i++) {
				const { state } = session.snapshot();
				if (state === "idle" || state === "streaming") return state;
				await Bun.sleep(10);
			}
			return session.snapshot().state;
		},
	};
}

/** The stream with this ID was up on the relay until just now. */
function justEnded(streamid: string, relay = RELAY) {
	recentRelaySession.valid(relaySessionKey(relay.host, relay.port, streamid));
	recentRelaySession.stopped();
}

test("a relay that still holds the last session gets another try, and the stream comes up", async () => {
	const b = await box();
	justEnded("busy-once");
	b.engine.refuseStarts(TURNED_AWAY);

	expect((await b.start("busy-once")).result).toBe("started");

	expect(b.engine.starts()).toHaveLength(2);
	expect(b.waits).toEqual([2000]);
	expect(b.engine.stops()).toEqual([]);
	expect(b.session.snapshot().state).toBe("streaming");
});

test("a relay that keeps refusing ends the Start after four tries, and the box is idle", async () => {
	const b = await box();
	justEnded("busy-for-good");
	b.engine.refuseStarts(...Array<StartRefusal>(9).fill(TURNED_AWAY));

	const outcome = await b.start("busy-for-good");

	expect(outcome.result).toBe("failed");
	expect(b.engine.starts()).toHaveLength(4);
	expect(b.waits).toEqual(BUSY_WAITS_MS);
	expect(await b.settled()).toBe("idle");

	// Pressed again: asked at once, and no automatic try after it.
	expect((await b.start("busy-for-good")).result).toBe("failed");
	expect(b.engine.starts()).toHaveLength(5);
	expect(b.waits).toEqual(BUSY_WAITS_MS);
});

test("a retry for a busy camera leaves a relay that just refused four times alone, too", async () => {
	const b = await box();
	justEnded("busy-then-camera");
	b.engine.refuseStarts(...Array<StartRefusal>(4).fill(TURNED_AWAY));
	expect((await b.start("busy-then-camera")).result).toBe("failed");
	expect(await b.settled()).toBe("idle");

	b.engine.refuseStarts(CAMERA_BUSY);
	expect((await b.start("busy-then-camera")).result).toBe("failed");
	expect(b.engine.starts()).toHaveLength(5);
	expect(b.waits).toEqual(BUSY_WAITS_MS);
});

test("the refusals of one relay do not hold back a retry at another", async () => {
	const b = await box();
	justEnded("first-relay");
	b.engine.refuseStarts(...Array<StartRefusal>(4).fill(TURNED_AWAY));
	expect((await b.start("first-relay")).result).toBe("failed");
	expect(await b.settled()).toBe("idle");

	justEnded("second-relay", OTHER_RELAY);
	b.engine.refuseStarts(TURNED_AWAY);
	expect((await b.start("second-relay", OTHER_RELAY)).result).toBe("started");
	expect(b.waits).toEqual([...BUSY_WAITS_MS, 2000]);
});

/**
 * A receiver whose slot is taken until `freeAt`. Like srtla_rec it hears nothing
 * from an address for a minute once it refused it five times within one.
 */
function limitingReceiver(freeAt: number) {
	let refused = 0;
	let hearsAgainAt = 0;
	return (now: number): StartRefusal[] => {
		if (now < hearsAgainAt) return [NO_ANSWER];
		if (now >= freeAt) return [];
		refused += 1;
		if (refused === 5) hearsAgainAt = now + 60_000;
		return [TURNED_AWAY];
	};
}

test("a Start that gave up on a busy relay leaves it open for the next Start", async () => {
	const b = await box();
	justEnded("busy-long");
	const answer = limitingReceiver(15_500);
	let now = 0;
	b.beforeRetry((ms) => {
		now += ms;
		b.engine.refuseStarts(...answer(now));
	});

	b.engine.refuseStarts(...answer(now));
	expect((await b.start("busy-long")).result).toBe("failed");
	expect(await b.settled()).toBe("idle");

	now = 20_000;
	b.engine.refuseStarts(...answer(now));
	expect((await b.start("busy-long")).result).toBe("started");
	expect(await b.settled()).toBe("streaming");
});

test("a Stop during the wait ends the Start for good", async () => {
	const b = await box();
	justEnded("busy-stopped");
	b.engine.refuseStarts(TURNED_AWAY);
	// The engine let go of the refused attempt, so a Stop naming it ends nothing.
	b.engine.handleStop((_params, reply) => reply("not_target"));
	const waiting = b.holdWait();

	const starting = b.start("busy-stopped");
	await waiting;
	const stopped = await b.session.stop("operator");

	expect(stopped.result).toBe("stopped");
	expect((await starting).result).not.toBe("started");
	expect(await b.settled()).toBe("idle");
	for (const fire of b.heldWaits) fire();
	await Bun.sleep(50);
	expect(b.engine.starts()).toHaveLength(1);
	expect(b.session.snapshot().state).toBe("idle");
});

test("a relay that never took this stream is asked once", async () => {
	const b = await box();
	b.engine.refuseStarts(TURNED_AWAY);

	expect((await b.start("never-live")).result).toBe("failed");

	expect(b.engine.starts()).toHaveLength(1);
	expect(b.waits).toEqual([]);
	expect(await b.settled()).toBe("idle");
});

test("a camera that is busy for a moment gets another try", async () => {
	const b = await box();
	b.engine.refuseStarts(CAMERA_BUSY);

	expect((await b.start("camera-busy")).result).toBe("started");

	expect(b.engine.starts()).toHaveLength(2);
	expect(b.waits).toEqual([2000]);
	expect(b.engine.stops()).toEqual([]);
	expect(b.session.snapshot().state).toBe("streaming");
});
