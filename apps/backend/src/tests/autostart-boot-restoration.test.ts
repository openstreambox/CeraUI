import { afterEach, describe, expect, spyOn, test } from "bun:test";

// The Start at boot on a real boot. main.ts reads the engine once, hands the
// rest of the boot restoration to a run it does not wait for, lowers the
// modem-replay barrier and only then asks for the Start at boot. The run was
// waiting for that barrier, so its own read of the engine is under way when
// the Start at boot reaches admission. These drive the real barrier, the real
// restoration run, the real autoStartStream and a real session owner in that
// order; only the engine's answer, the config validation and the launch are
// stood in for.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../helpers/logger.ts";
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
	runStreamRestoration,
	settleStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import type { EngineRuntimeState } from "../modules/streaming/streaming-backend.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import * as launcher from "../modules/streaming/streamloop/start-stream.ts";

const BOOT_ID = "11111111-1111-4111-8111-111111111111";

const tick = () => new Promise<void>((done) => setImmediate(done));

/**
 * A booting box: one link, a saved test pattern, the barrier still raised.
 * `reconcileWaitMs` shortens the bound of the wait for the engine's answer.
 */
async function bootingBox(reconcileWaitMs?: number) {
	const directory = await mkdtemp(join(tmpdir(), "autostart-boot-"));
	const marker = {
		markerPath: join(directory, "armed.json"),
		readBootId: () => BOOT_ID,
		readMarker: (file: string) =>
			existsSync(file) ? readFileSync(file, "utf8") : undefined,
		writeMarker: (file: string, contents: string) =>
			writeFileSync(file, contents),
		removeMarker: (file: string) => rmSync(file, { force: true }),
	};
	// Every read of the engine, in order, answered by the test.
	const queries: PromiseWithResolvers<EngineRuntimeState>[] = [];
	// How each Start that reached the session owner ended.
	const starts: string[] = [];
	let live = false;
	const session = orchestrator.createStreamSessionOrchestrator({
		createAttemptId: () => "boot-autostart",
		setStreamingStatus: (value) => {
			live = value;
		},
		getStreamingStatus: () => live,
		queryRuntime: () => {
			const query = Promise.withResolvers<EngineRuntimeState>();
			queries.push(query);
			return query.promise;
		},
		stopRuntime: async () => {},
		awaitRecovery: awaitRecoveryBarrier,
		recoveryPending: isRecoveryPending,
		...(reconcileWaitMs === undefined ? {} : { reconcileWaitMs }),
	});
	const reconcile = spyOn(
		orchestrator,
		"reconcileStreamSession",
	).mockImplementation((current) => session.reconcile(current));
	const launch = spyOn(launcher, "startStream").mockResolvedValue({
		success: true,
	} as never);
	const warned = spyOn(logger, "warn").mockImplementation(() => {});
	const spies = [
		reconcile,
		launch,
		warned,
		spyOn(orchestrator, "startStreamSession").mockImplementation(
			async (request) => {
				const ended = await session.start(request);
				starts.push(ended.result);
				return ended;
			},
		),
		spyOn(orchestrator, "getStreamSessionSnapshot").mockImplementation(() =>
			session.snapshot(),
		),
		spyOn(streaming, "getIsStreaming").mockImplementation(() => live),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(srtla, "resolveSrtla").mockResolvedValue("192.0.2.2"),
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

	// main.ts, in its order: the barrier goes up before the control server
	// binds, and the intent the Start at boot carries is taken there too.
	resetRecoveryBarrier();
	beginRecoveryBarrier();
	const bootIntent = captureOperatorStopIntent();
	// The boot's first read of the engine, which main.ts waits for.
	const first = orchestrator.reconcileStreamSession();
	await tick();
	queries[0]?.resolve("idle");
	expect(await first).toBe("idle");

	return {
		session,
		marker,
		queries,
		starts,
		reconcile,
		launch,
		bootIntent,
		/** What the device logged as a warning, by message. */
		warnings: () => warned.mock.calls.map(([message]) => message),
		/** `void runStreamRestoration()`, with every default but the marker's files. */
		restoration: () => runStreamRestoration({ marker, publish: () => {} }),
		/**
		 * The same run on a box whose backend restarted while it was live: the
		 * marker is this boot's. Its launch goes through the real session owner
		 * after the preparation a real launch does first.
		 */
		restorationOfThisBoot: (launched: () => void) => {
			writeFileSync(
				marker.markerPath,
				JSON.stringify({
					armedAt: 1,
					bootId: BOOT_ID,
					config: { pipeline: "test" },
				}),
			);
			return runStreamRestoration({
				marker,
				publish: () => {},
				launch: async (_config, current) => {
					await tick();
					if (!current()) return { ok: false, reason: "start_cancelled" };
					const ended = await orchestrator.startStreamSession({
						origin: "restoration",
						launch: async () => {
							launched();
						},
					});
					return ended.result === "started"
						? { ok: true }
						: { ok: false, reason: "start_failed" };
				},
			});
		},
		dispose: async () => {
			for (const query of queries) query.resolve("idle");
			await settleStreamRestoration();
			resetRecoveryBarrier();
			for (const spy of spies) spy.mockRestore();
			await rm(directory, { recursive: true, force: true });
		},
	};
}

describe("the Start at boot and the boot restoration's read of the engine", () => {
	let dispose = async () => {};

	afterEach(async () => {
		await dispose();
		dispose = async () => {};
	});

	test("the restoration run reads the engine again as soon as the barrier lowers", async () => {
		const box = await bootingBox();
		dispose = box.dispose;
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
		const box = await bootingBox();
		dispose = box.dispose;
		const restoring = box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		expect(box.session.snapshot().state).toBe("reconciling");

		// main.ts asks for the Start at boot with the barrier already lowered.
		const boot = autoStartStream(1, box.bootIntent);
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
		const box = await bootingBox();
		dispose = box.dispose;
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = orchestrator.reconcileStreamSession();
		await tick();
		expect(box.session.snapshot().state).toBe("reconciling");

		const boot = autoStartStream(1, box.bootIntent);
		await tick();
		expect(box.starts).toEqual([]);

		box.queries[1]?.resolve("idle");
		await reconnect;
		await boot;

		expect(box.starts).toEqual(["started"]);
		expect(box.launch).toHaveBeenCalledTimes(1);
	});

	test("a stream the read finds running is not started a second time", async () => {
		const box = await bootingBox();
		dispose = box.dispose;
		const restoring = box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const boot = autoStartStream(1, box.bootIntent);
		await tick();

		// The engine kept the stream through the backend's restart.
		box.queries[1]?.resolve("streaming");
		expect(await restoring).toEqual({ result: "adopted" });
		await boot;

		expect(box.launch).not.toHaveBeenCalled();
		expect(box.session.snapshot().state).toBe("streaming");
	});

	test("a stream the restoration brings back is its launch alone, and is not refused", async () => {
		const box = await bootingBox();
		dispose = box.dispose;
		let restored = 0;
		const restoring = box.restorationOfThisBoot(() => {
			restored++;
		});
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const boot = autoStartStream(1, box.bootIntent);
		await tick();

		// The engine lost the stream: the run restores it.
		box.queries[1]?.resolve("idle");
		expect(await restoring).toMatchObject({ result: "recovered" });
		await boot;

		expect(restored).toBe(1);
		expect(box.starts).toEqual(["started"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.session.snapshot().state).toBe("streaming");
	});

	test("an operator Stop during the wait wins, whatever the engine then says", async () => {
		const box = await bootingBox();
		dispose = box.dispose;
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = orchestrator.reconcileStreamSession();
		await tick();
		const boot = autoStartStream(1, box.bootIntent);
		await tick();

		noteOperatorStopIntent();
		box.queries[1]?.resolve("idle");
		await reconnect;
		await boot;

		expect(box.starts).toEqual(["cancelled"]);
		expect(box.launch).not.toHaveBeenCalled();
	});

	test("an operator Stop while the restoration is waited for ends the Start at boot before it asks", async () => {
		const box = await bootingBox();
		dispose = box.dispose;
		const restoring = box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();
		const boot = autoStartStream(1, box.bootIntent);
		await tick();

		noteOperatorStopIntent();
		box.queries[1]?.resolve("idle");
		await restoring;
		await boot;

		expect(box.starts).toEqual([]);
		expect(box.launch).not.toHaveBeenCalled();
	});

	test("an engine that does not answer is waited for within the bound, then the Start at boot is refused once", async () => {
		const box = await bootingBox(20);
		dispose = box.dispose;
		expect(completeRecoveryBarrier()).toBe(true);
		void orchestrator.reconcileStreamSession();
		await tick();

		// The second read is never answered.
		await autoStartStream(1, box.bootIntent);

		expect(box.starts).toEqual(["busy"]);
		expect(box.launch).not.toHaveBeenCalled();
		expect(box.warnings()).toContain(
			"start at boot stopped waiting for the engine to say what it runs",
		);
		// Asked once: nothing asks again when the engine answers after all.
		box.queries[1]?.resolve("idle");
		await tick();
		expect(box.starts).toEqual(["busy"]);
		expect(box.launch).not.toHaveBeenCalled();
	});

	test("a restoration run that does not settle is waited for within its bound", async () => {
		const box = await bootingBox(20);
		dispose = box.dispose;
		void box.restoration();
		expect(completeRecoveryBarrier()).toBe(true);
		await tick();

		// The run's read of the engine is never answered.
		await autoStartStream(1, box.bootIntent, 20);

		expect(box.warnings()).toContain(
			"autostart stopped waiting for the stream restoration",
		);
		expect(box.starts).toEqual(["busy"]);
		expect(box.launch).not.toHaveBeenCalled();
	});

	test("a Start from the page during the read is still refused as busy", async () => {
		const box = await bootingBox();
		dispose = box.dispose;
		expect(completeRecoveryBarrier()).toBe(true);
		const reconnect = orchestrator.reconcileStreamSession();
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

// A Stop ends anything a case left behind.
afterEach(() => {
	noteOperatorStopIntent();
});
