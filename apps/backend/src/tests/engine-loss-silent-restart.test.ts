/**
 * Field regression: Start, then the receiver went away. With
 * egress blocked the engine withheld its systemd watchdog ("frames not
 * advancing") and was killed after 90 s. The backend retired the lost session
 * as `reconciling` with the stream still shown live. The restarted cerastream
 * is idle and sends no status at all, so every runtime query stayed
 * `unknown`: restoration gave up `runtime_state_unknown`, and the device kept
 * "Live / Degraded", the stream's `/run/ceralive/streaming` marker and the
 * update refusal until an operator Stop in the unconfirmed band, even across
 * a backend restart.
 *
 * What may settle it: the engine running now started after the stream's
 * marker was last written, so the stream's engine process is gone; the new
 * engine is silent and answers that it runs no session; and no `srtla_send`
 * runs anywhere. Anything short of that keeps the old protection.
 */
import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ATTEMPT_SCOPED_START_FEATURE,
	connect,
	rpcRequestSchema,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import { ENGINE_STATE_RECONCILE_TIMEOUT } from "../helpers/timing-constants.ts";
import { getConfigFilePath, setConfigFilePath } from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import { defaultArmedStreamMarkerDeps } from "../modules/streaming/armed-stream-marker.ts";
import { MINIMAL_SAFE_CAPABILITIES } from "../modules/streaming/capabilities.ts";
import {
	CerastreamBackend,
	cerastreamBackend,
} from "../modules/streaming/cerastream-backend.ts";
import * as engineUnit from "../modules/streaming/engine-unit-state.ts";
import { otaStreamingMarkerPath } from "../modules/streaming/ota-streaming-marker.ts";
import { STOP_DEADLINE_MS } from "../modules/streaming/start-lifecycle-timing.ts";
import * as launchOwnership from "../modules/streaming/stream-launch-ownership.ts";
import * as restoration from "../modules/streaming/stream-restoration.ts";
import {
	getStreamSessionSnapshot,
	reconcileLostStreamSession,
	reconcileStreamSession,
	startStreamSession,
	stopStreamSession,
	streamLiveness,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { getIsStreaming } from "../modules/streaming/streaming.ts";
import {
	initShutdownProtection,
	resetShutdownProtectionForTest,
} from "../modules/system/shutdown-protection.ts";

afterEach(async () => {
	const query = spyOn(
		cerastreamBackend,
		"reconcileRuntimeState",
	).mockResolvedValue("idle");
	await reconcileStreamSession();
	query.mockRestore();
});

type Engine = {
	streaming: boolean;
	/** Sends no status on a subscription, like an idle cerastream 2026.9.8. */
	silent: boolean;
	/** What `list-switch-targets` reports. */
	session?: string;
	/** An engine without `list-switch-targets`: it answers with an RPC error. */
	noSnapshot?: boolean;
};

type Field = {
	readonly mutations: string[];
	readonly backend: CerastreamBackend;
	/**
	 * Kill the engine under the live session and start a fresh one. With
	 * `unknown`, the engine-restart restoration that the loss starts gets no
	 * engine answer in its window (the engine was still coming up).
	 */
	readonly restart: (
		next: Engine,
		startedAt: number | undefined,
		answer?: "engine" | "unknown",
	) => Promise<void>;
	readonly launches: () => number;
	/** What the reconnect window was handed: the cause of each failure. */
	readonly handedOver: () => readonly string[];
	/** That restoration's outcome. */
	readonly restored: () => Promise<
		Awaited<ReturnType<typeof restoration.runStreamRestoration>>
	>;
	/**
	 * The engine answers again: it reports its state on every open subscription
	 * and on each later one. Settles once each observer it answered hung up.
	 */
	readonly answers: () => Promise<void>;
	/** Whether the host's logind shutdown block is held. */
	readonly shutdownBlocked: () => boolean;
};

async function liveStreamOnEngine(
	hooks: {
		/** Runs as each control connection opens (the Start's among them). */
		readonly onConnect?: () => void;
		/** The marker's mtime as the engine receives `start`. */
		readonly onStart?: (markerMtimeMs: number) => void;
		/** The engine takes attempt-scoped Starts (`prepare-start` first). */
		readonly scoped?: boolean;
		/** Every RPC method the engine was asked, in order. */
		readonly methods?: string[];
		/** The engine sends no status on a subscription from the start. */
		readonly silent?: boolean;
	} = {},
): Promise<Field> {
	const dir = await mkdtemp(join(tmpdir(), "elsr"));
	const socketPath = join(dir, "s");
	const previousConfig = getConfigFilePath();
	setConfigFilePath(join(dir, "config.json"));
	let shutdownBlocked = false;
	resetShutdownProtectionForTest();
	initShutdownProtection(() => {
		shutdownBlocked = true;
		return () => {
			shutdownBlocked = false;
		};
	});
	const mutations: string[] = [];
	let engine: Engine = { streaming: false, silent: hooks.silent === true };
	let startedAt: number | undefined;
	let breakControl: (() => Promise<void>) | undefined;
	let sendStatus: () => void = () => {};
	const subscribed = new Map<() => void, Promise<void>>();
	const server = Bun.listen<{
		buffer: string;
		readonly engine: Engine;
		readonly closed: PromiseWithResolvers<void>;
		readonly status: () => void;
	}>({
		unix: socketPath,
		socket: {
			open(peer) {
				const closed = Promise.withResolvers<void>();
				const status = () => {
					const { streaming, silent } = peer.data.engine;
					if (silent) return;
					peer.write(
						`${JSON.stringify({
							jsonrpc: "2.0",
							method: "event",
							params: {
								type: "status",
								seq: 1,
								streaming,
								state: streaming ? "streaming" : "idle",
							},
						})}\n`,
					);
				};
				peer.data = { buffer: "", engine, closed, status };
				sendStatus = status;
				if (breakControl === undefined)
					breakControl = () => {
						peer.end();
						return closed.promise;
					};
			},
			data(peer, chunk) {
				const lines = (peer.data.buffer + chunk.toString()).split("\n");
				peer.data.buffer = lines.pop() ?? "";
				const current = peer.data.engine;
				for (const line of lines) {
					const request = rpcRequestSchema.parse(JSON.parse(line));
					hooks.methods?.push(request.method);
					let result: unknown;
					switch (request.method) {
						case "prepare-start":
							result = {
								attempt_id: "40cc1000-7013-42ca-8994-6808596684eb",
								expires_in_ms: 30_000,
							};
							break;
						case "hello":
							result = {
								protocol: "cerastream-ipc/1",
								schema_version: SCHEMA_VERSION,
								engine_version: "fixture",
							};
							break;
						case "subscribe-events":
							subscribed.set(peer.data.status, peer.data.closed.promise);
							result = { subscribed: ["status"] };
							break;
						case "get-capabilities":
							result = hooks.scoped
								? {
										...MINIMAL_SAFE_CAPABILITIES,
										features: [ATTEMPT_SCOPED_START_FEATURE],
									}
								: MINIMAL_SAFE_CAPABILITIES;
							break;
						case "list-devices":
							result = { devices: [] };
							break;
						case "list-switch-targets":
							if (current.noSnapshot) {
								peer.write(
									`${JSON.stringify({
										jsonrpc: "2.0",
										id: request.id,
										error: { code: -32601, message: "Method not found" },
									})}\n`,
								);
								continue;
							}
							result =
								current.session === undefined
									? { switch_targets: [] }
									: { session_id: current.session, switch_targets: [] };
							break;
						case "start":
							hooks.onStart?.(statSync(otaStreamingMarkerPath()).mtimeMs);
							mutations.push("start");
							current.streaming = true;
							result = {
								session_id: "cs-1",
								state: "streaming",
								...((request.params as { attempt_id?: string } | undefined)
									?.attempt_id === undefined
									? {}
									: {
											attempt_id: (request.params as { attempt_id: string })
												.attempt_id,
										}),
							};
							break;
						case "stop":
							mutations.push("stop");
							current.streaming = false;
							result = { state: "idle" };
							break;
						default:
							throw new Error(`Unexpected RPC: ${request.method}`);
					}
					peer.write(
						`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`,
					);
				}
			},
			close(peer) {
				subscribed.delete(peer.data.status);
				peer.data.closed.resolve();
			},
		},
	});
	const clients: Awaited<ReturnType<typeof connect>>[] = [];
	const backend = new CerastreamBackend({
		connect: async (options) => {
			const client = await connect({ ...options, socketPath });
			hooks.onConnect?.();
			const status = sendStatus;
			const subscribe = client.subscribeEvents.bind(client);
			client.subscribeEvents = async (params, handler) => {
				const subscription = await subscribe(params, handler);
				status();
				return subscription;
			};
			clients.push(client);
			return client;
		},
		// Shorten the status observation window for the silent engine fixture.
		scheduleTimeout: (callback, delayMs) =>
			setTimeout(
				callback,
				delayMs === ENGINE_STATE_RECONCILE_TIMEOUT ? 40 : delayMs,
			),
	});
	const spies = [
		spyOn(cerastreamBackend, "stop").mockImplementation(
			backend.stop.bind(backend),
		),
		spyOn(cerastreamBackend, "confirmStop").mockImplementation(
			backend.confirmStop.bind(backend),
		),
		spyOn(cerastreamBackend, "reconcileRuntimeState").mockImplementation(
			backend.reconcileRuntimeState.bind(backend),
		),
		// The host's systemctl is never asked: this is the engine unit's start,
		// and its unit always has a process.
		spyOn(engineUnit, "engineMainStartedAt").mockImplementation(
			async () => startedAt,
		),
		spyOn(engineUnit, "engineUnitStopped").mockResolvedValue(false),
	];
	let launches = 0;
	const handedOver: string[] = [];
	let observed:
		| PromiseWithResolvers<
				Awaited<ReturnType<typeof restoration.runStreamRestoration>>
		  >
		| undefined;
	let answer: "engine" | "unknown" = "engine";
	const runRestoration = restoration.runStreamRestoration;
	let clock = 0;
	const restoreSpy = spyOn(
		restoration,
		"runStreamRestoration",
	).mockImplementation((_overrides, trigger) => {
		const run = runRestoration(
			{
				marker: {
					...defaultArmedStreamMarkerDeps,
					readMarker: () =>
						JSON.stringify({
							bootId: "test",
							armedAt: 1,
							config: { pipeline: "hdmi" },
						}),
					readBootId: () => "test",
					writeMarker: () => {},
				},
				awaitRecovery: async () => {},
				...(answer === "unknown"
					? { runtimeState: async () => "unknown" as const }
					: {}),
				now: () => clock,
				wait: async (ms) => {
					clock += ms;
				},
				publish: () => {},
				// The receiver is still gone: the relaunch fails at its handshake.
				launch: async () => {
					launches++;
					return {
						ok: false,
						reason: "start_failed",
						failureClass: "engine_internal",
					};
				},
				// The reconnect window takes the failed attempt over; its own
				// retries are covered in stream-reconnect.test.ts.
				reconnect: async (_retry, _current, failure) => {
					handedOver.push(failure.cause);
					return true;
				},
			},
			trigger,
		);
		observed ??= Promise.withResolvers();
		void run.then(observed.resolve, observed.reject);
		return run;
	});
	onTestFinished(async () => {
		restoreSpy.mockRestore();
		for (const spy of spies) spy.mockRestore();
		for (const client of clients) await client.close();
		server.stop(true);
		setConfigFilePath(previousConfig);
		resetShutdownProtectionForTest();
		await rm(dir, { recursive: true, force: true });
	});

	expect(
		await startStreamSession({
			origin: "ui",
			launch: () =>
				backend.start(
					{ max_br: 8000, srt_latency: 2000, balancer: "adaptive" },
					{
						pipeline: "hdmi",
						host: "127.0.0.1",
						port: 9000,
						streamid: "field",
					},
				),
		}),
	).toMatchObject({ result: "started" });
	expect(existsSync(otaStreamingMarkerPath())).toBe(true);

	return {
		mutations,
		backend,
		launches: () => launches,
		handedOver: () => handedOver,
		restart: async (next, engineStartedAt, with_ = "engine") => {
			if (breakControl === undefined)
				throw new Error("Expected a control peer");
			answer = with_;
			engine.streaming = false;
			engine = next;
			startedAt = engineStartedAt;
			observed = Promise.withResolvers();
			await breakControl();
			// The device poll is how production first meets the dead socket.
			expect(await backend.listDevicesIfActive()).toBeNull();
		},
		restored: () => {
			if (observed === undefined) throw new Error("No restoration started");
			return observed.promise;
		},
		answers: async () => {
			engine.silent = false;
			const observers = [...subscribed];
			for (const [status] of observers) status();
			await Promise.all(observers.map(([, hungUp]) => hungUp));
		},
		shutdownBlocked: () => shutdownBlocked,
	};
}

/** The continuity record a watchdog kill leaves: its sender is long gone. */
function writeDeadSenderLifetime(): void {
	const dir = process.env.CERALIVE_CONTINUITY_DIR;
	if (dir === undefined) throw new Error("test preload sets the directory");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "lifetime.json"),
		JSON.stringify({
			version: 1,
			bootId: "test",
			lifetime: "00000000-0000-4000-8000-000000000000",
			pid: 2_147_483_000,
			startTime: "1",
			host: "backend-child",
			invocation: null,
		}),
	);
	onTestFinished(() => rmSync(join(dir, "lifetime.json"), { force: true }));
}

/** A `srtla_send` this process does not own, in the census's process table. */
function foreignSender(): () => void {
	const root = process.env.CERALIVE_SENDER_CENSUS_PROC_ROOT;
	if (root === undefined) throw new Error("test preload sets the root");
	mkdirSync(join(root, "424242"), { recursive: true });
	writeFileSync(join(root, "424242", "comm"), "srtla_send\n");
	const gone = () =>
		rmSync(join(root, "424242"), { recursive: true, force: true });
	onTestFinished(gone);
	return gone;
}

const afterTheMarker = () => Date.now() + 60_000;

test("a silent engine restarted under the stream ends idle once restoration gives up", async () => {
	writeDeadSenderLifetime();
	const field = await liveStreamOnEngine();
	// The engine is still coming up during the restoration window.
	await field.restart(
		{ streaming: false, silent: true },
		afterTheMarker(),
		"unknown",
	);
	expect(await field.restored()).toEqual({
		result: "failed",
		reason: "runtime_state_unknown",
		elapsedMs: 10_000,
	});
	expect(getStreamSessionSnapshot().state).toBe("reconciling");

	// The settled reconnect loop's next control check reaches the loss.
	await reconcileLostStreamSession(() => true);

	expect(getStreamSessionSnapshot().state).toBe("idle");
	expect(streamLiveness()).toBe("idle");
	expect(getIsStreaming()).toBe(false);
	expect(existsSync(otaStreamingMarkerPath())).toBe(false);
	expect(field.launches()).toBe(0);
	// Nothing was sent to the new engine: it had nothing to stop.
	expect(field.mutations).toEqual(["start"]);
	// The continuity record is observation only and is left as it was.
	expect(
		readFileSync(
			join(process.env.CERALIVE_CONTINUITY_DIR ?? "", "lifetime.json"),
			"utf8",
		),
	).toContain("2147483000");
});

test("restoration that meets the silent engine in time makes its one attempt from idle, and the reconnect window goes on", async () => {
	const field = await liveStreamOnEngine();
	await field.restart({ streaming: false, silent: true }, afterTheMarker());

	expect(await field.restored()).toMatchObject({
		result: "reconnecting",
		reason: "start_failed",
	});
	expect(field.launches()).toBe(1);
	expect(field.handedOver()).toEqual(["remote"]);
	expect(getStreamSessionSnapshot().state).toBe("idle");
	expect(getIsStreaming()).toBe(false);
	expect(existsSync(otaStreamingMarkerPath())).toBe(false);
});

/**
 * A silent engine never re-sends an Idle that settled before the Stop's
 * release check subscribed, so the check reads the engine's own session. One
 * that still names a session, or cannot report one, leaves the operator's
 * Stop unconfirmed: the session stays reconciling, armed, marked and
 * shutdown-blocked, and no stream end is recorded. Only an engine that
 * answers again releases it.
 */
const UNCONFIRMED_STOP_TEST_MS = STOP_DEADLINE_MS + 5_000;
async function expectUnconfirmedStop(field: Field): Promise<void> {
	const emit = spyOn(events, "emitEvent");
	try {
		expect(await stopStreamSession("operator")).toEqual({
			result: "stop_failed",
			reason: "release_unproven",
		});
		expect(getStreamSessionSnapshot().state).toBe("reconciling");
		expect(getIsStreaming()).toBe(true);
		expect(existsSync(otaStreamingMarkerPath())).toBe(true);
		expect(field.shutdownBlocked()).toBe(true);
		expect(
			emit.mock.calls.filter(([code]) => code === "stream_stopped"),
		).toEqual([]);
	} finally {
		emit.mockRestore();
		// The reconcile an engine reconnect runs takes its Idle as the
		// admission handback.
		await field.answers();
		await reconcileStreamSession();
	}
	expect(getStreamSessionSnapshot().state).toBe("idle");
}

/**
 * A silent engine that answers the operator's Stop with Idle and reports no
 * session settles it once the sweep ran. The marker and the shutdown block
 * go with it.
 */
async function expectConfirmedStop(field: Field): Promise<void> {
	const emit = spyOn(events, "emitEvent");
	let confirmed = false;
	try {
		expect(await stopStreamSession("operator")).toEqual({ result: "stopped" });
		expect(field.mutations.at(-1)).toBe("stop");
		expect(getStreamSessionSnapshot().state).toBe("idle");
		expect(getIsStreaming()).toBe(false);
		expect(existsSync(otaStreamingMarkerPath())).toBe(false);
		expect(field.shutdownBlocked()).toBe(false);
		expect(
			emit.mock.calls.filter(([code]) => code === "stream_stopped"),
		).toHaveLength(1);
		confirmed = true;
	} finally {
		emit.mockRestore();
		if (!confirmed) {
			// Release a held session as the unconfirmed case does, so the next
			// test starts from Idle and reports its own failure, not a busy Start.
			await field.answers();
			await reconcileStreamSession();
		}
	}
}

test(
	"without proof the engine was restarted, a silent engine keeps the session protected",
	async () => {
		const field = await liveStreamOnEngine();
		// Same socket loss, but the unit's start cannot be read (or is older).
		await field.restart({ streaming: false, silent: true }, undefined);

		expect(await field.restored()).toMatchObject({
			result: "failed",
			reason: "runtime_state_unknown",
		});
		await reconcileLostStreamSession(() => true);

		expect(getStreamSessionSnapshot().state).toBe("reconciling");
		expect(getIsStreaming()).toBe(true);
		expect(existsSync(otaStreamingMarkerPath())).toBe(true);
		expect(field.shutdownBlocked()).toBe(true);
		expect(field.launches()).toBe(0);

		// The band's Stop reaches the engine, which answers it with Idle.
		await expectConfirmedStop(field);
	},
	UNCONFIRMED_STOP_TEST_MS,
);

test(
	"an engine that names a session is never settled by its silence",
	async () => {
		const field = await liveStreamOnEngine();
		await field.restart(
			{ streaming: true, silent: true, session: "cs-9" },
			afterTheMarker(),
			"unknown",
		);
		await field.restored();
		await reconcileLostStreamSession(() => true);

		expect(getStreamSessionSnapshot().state).toBe("reconciling");
		expect(getIsStreaming()).toBe(true);
		expect(existsSync(otaStreamingMarkerPath())).toBe(true);
		expect(field.mutations).toEqual(["start"]);
		await expectUnconfirmedStop(field);
	},
	UNCONFIRMED_STOP_TEST_MS,
);

test(
	"a sender this process does not own keeps the session protected",
	async () => {
		const field = await liveStreamOnEngine();
		const senderGone = foreignSender();
		await field.restart(
			{ streaming: false, silent: true },
			afterTheMarker(),
			"unknown",
		);
		await field.restored();
		await reconcileLostStreamSession(() => true);

		expect(getStreamSessionSnapshot().state).not.toBe("idle");
		expect(existsSync(otaStreamingMarkerPath())).toBe(true);
		expect(field.shutdownBlocked()).toBe(true);
		expect(field.launches()).toBe(0);
		senderGone();
		await expectConfirmedStop(field);
	},
	UNCONFIRMED_STOP_TEST_MS,
);

test(
	"a replaced engine that cannot report its session keeps the session protected",
	async () => {
		const field = await liveStreamOnEngine();
		await field.restart(
			{ streaming: false, silent: true, noSnapshot: true },
			afterTheMarker(),
			"unknown",
		);
		await field.restored();
		await reconcileLostStreamSession(() => true);

		expect(getStreamSessionSnapshot().state).toBe("reconciling");
		expect(existsSync(otaStreamingMarkerPath())).toBe(true);
		await expectUnconfirmedStop(field);
	},
	UNCONFIRMED_STOP_TEST_MS,
);

test(
	"an operator Stop on an engine that never re-sends its Idle settles and lifts the shutdown block",
	async () => {
		const field = await liveStreamOnEngine({ silent: true });
		expect(getStreamSessionSnapshot().state).toBe("streaming");
		expect(field.shutdownBlocked()).toBe(true);
		await expectConfirmedStop(field);
	},
	UNCONFIRMED_STOP_TEST_MS,
);

/**
 * Review regression (spec r2 P1): admission dates the marker before the
 * engine is asked. If that Start is never committed (its reply lost, the
 * rollback failed, the backend died first), only a date set as the Start goes
 * out keeps the marker younger than the engine that may now run it.
 */
test.each(["legacy", "attempt-scoped"] as const)(
	"the marker is dated as each Start goes out to the engine (%s)",
	async (kind) => {
		const longAgo = new Date(Date.now() - 600_000);
		const seen: number[] = [];
		const methods: string[] = [];
		let connected = 0;
		await liveStreamOnEngine({
			scoped: kind === "attempt-scoped",
			methods,
			onConnect: () => {
				// The admission write happened long before this engine came up.
				if (connected++ === 0 && existsSync(otaStreamingMarkerPath()))
					utimesSync(otaStreamingMarkerPath(), longAgo, longAgo);
			},
			onStart: (mtime) => seen.push(mtime),
		});
		expect(methods.includes("prepare-start")).toBe(kind === "attempt-scoped");
		expect(seen).toHaveLength(1);
		expect(seen[0]).toBeGreaterThan(longAgo.getTime() + 60_000);
		expect(await stopStreamSession("operator")).toEqual({ result: "stopped" });
	},
);

/**
 * A failed Start that never noted it may be written settles on a silent
 * engine's answer naming no session (stream-start-deadline-silent-engine
 * .test.ts), so every Start must note it before it goes out.
 */
test.each(["legacy", "attempt-scoped"] as const)(
	"each Start notes it may be written before it goes out (%s)",
	async (kind) => {
		const noted = spyOn(launchOwnership, "noteStartMayBeWritten");
		onTestFinished(() => noted.mockRestore());
		const notedAtStart: number[] = [];
		await liveStreamOnEngine({
			scoped: kind === "attempt-scoped",
			onStart: () => notedAtStart.push(noted.mock.calls.length),
		});
		expect(notedAtStart).toHaveLength(1);
		expect(notedAtStart[0]).toBeGreaterThan(0);
		expect(await stopStreamSession("operator")).toEqual({ result: "stopped" });
	},
);
