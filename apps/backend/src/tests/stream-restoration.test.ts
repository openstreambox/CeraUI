/*
 * Todo 42 — one-shot stream restoration after engine death.
 *
 * Wave3 measured 0/6 stream-level resumptions after a SIGKILL + systemd restart:
 * `noteConnectionLoss` retired the session and nothing ever tried again. These
 * cases pin the replacement, and the thing they mostly pin is when it must NOT
 * fire.
 *
 * Every named gate gets its own case that flips ONE condition and proves the
 * restoration does not happen — a table where all the rows pass together would
 * not tell us which gate is load-bearing. The discrimination table
 * (adopt / restore / neither) and the stop-cause table get the same treatment,
 * and the one-shot property is asserted by RUNNING the runner twice against a
 * real on-disk marker rather than by reading the code.
 */

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LifecycleState } from "@ceraui/rpc/schemas";

import { logger } from "../helpers/logger.ts";
import { triggerNetworkInterfacesChange } from "../modules/network/network-interfaces.ts";
import * as leases from "../modules/streaming/adapter-leases.ts";
import {
	type ArmedStreamConfig,
	type ArmedStreamMarker,
	type ArmedStreamMarkerDeps,
	clearArmedStreamMarker,
	decideStreamRestoration,
	holdArmedStreamMarker,
	notePlannedShutdown,
	noteStreamStopped,
	RESTORATION_BOUND_MS,
	readArmedStreamMarker,
	type StreamStopCause,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	StreamStartCancelled,
	StreamStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import {
	armStreamRestoration,
	type RestorationLaunchOutcome,
	type RestorationRetry,
	type RestorationRunOutcome,
	runStreamRestoration,
	type StreamRestorationDeps,
	settleStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { reportStartTerminalFailure } from "../modules/streaming/stream-start-retry-reporting.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import type { EngineRuntimeState } from "../modules/streaming/streaming-backend.ts";
import * as session from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as launch from "../modules/streaming/streamloop/start-stream.ts";
import * as notifications from "../modules/ui/notifications.ts";

const BOOT_A = "11111111-1111-4111-8111-111111111111";
const BOOT_B = "22222222-2222-4222-8222-222222222222";

const PUBLISHED = {
	ok: true,
	generation: 1,
	changed: true,
	sidecarPath: "bind-map.json",
} satisfies BindMapPublication;

const SAMPLE_CONFIG: ArmedStreamConfig = {
	delay: 0,
	pipeline: "hdmi",
	acodec: "opus",
	asrc: "Auto",
	srtla_addr: "ingest.example.tv",
	srtla_port: 5000,
	srt_streamid: "abc",
	srt_latency: 2000,
	max_br: 6000,
	resolution: "1080p",
	framerate: 30,
	source: "/dev/video0",
};

let markerDir: string;
let markerPath: string;
let bootId: string | undefined;

function markerDeps(): ArmedStreamMarkerDeps {
	return {
		markerPath,
		readMarker: (path) => {
			try {
				return fs.readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		},
		writeMarker: (path, contents) => fs.writeFileSync(path, contents),
		removeMarker: (path) => {
			try {
				fs.unlinkSync(path);
			} catch {
				// already gone
			}
		},
		readBootId: () => bootId,
	};
}

function plant(overrides: Partial<ArmedStreamMarker> = {}): ArmedStreamMarker {
	const marker: ArmedStreamMarker = {
		armedAt: 1_000,
		bootId: BOOT_A,
		config: SAMPLE_CONFIG,
		...overrides,
	};
	fs.writeFileSync(markerPath, JSON.stringify(marker));
	return marker;
}

function onDisk(): ArmedStreamMarker | undefined {
	return readArmedStreamMarker(markerDeps());
}

beforeEach(() => {
	markerDir = mkdtempSync(join(tmpdir(), "ceraui-armed-"));
	markerPath = join(markerDir, "stream.armed.json");
	bootId = BOOT_A;
});

afterEach(async () => {
	await settleStreamRestoration();
	rmSync(markerDir, { recursive: true, force: true });
});

const eligible = {
	marker: {
		armedAt: 1_000,
		bootId: BOOT_A,
		config: SAMPLE_CONFIG,
	} satisfies ArmedStreamMarker,
	runtimeState: "idle" as EngineRuntimeState,
	lifecycleState: "idle" as LifecycleState,
	currentBootId: BOOT_A,
	elapsedMs: 0,
};

test("restoration refuses a failed publication and reports the cause", async () => {
	plant();
	const broadcast = spyOn(
		notifications,
		"notificationBroadcast",
	).mockImplementation(() => {});
	const warn = spyOn(logger, "warn").mockImplementation(() => logger);
	const released = spyOn(leases, "closeAdapterLeases");
	const spawn = spyOn(launch, "startStream").mockResolvedValue({
		success: true,
	});
	const prepare = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockResolvedValue({
		ok: false,
		reason: "ips_write_failed",
		changed: false,
	});
	// The admitted launch runs: the publication is the session's own step.
	const start = spyOn(orchestrator, "startStreamSession").mockImplementation(
		async (request) => {
			const refusal = await request
				.launch({ attemptId: "restore", generation: 92 } as never)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(refusal).toBeInstanceOf(StreamStartFailure);
			return {
				result: "failed",
				attemptId: "restore",
				failure: (refusal as StreamStartFailure).failure,
			} as never;
		},
	);
	const spies = [
		broadcast,
		warn,
		released,
		spawn,
		prepare,
		start,
		spyOn(streaming, "validateConfig").mockResolvedValue({
			pipeline: {} as never,
			srtlaAddr: "203.0.113.1",
			srtlaPort: 5000,
			streamid: "constructed",
		}),
	];
	try {
		const reconnect = mock<StreamRestorationDeps["reconnect"]>(
			async () => false,
		);
		const outcome = await runStreamRestoration({
			marker: markerDeps(),
			runtimeState: async () => "idle",
			lifecycleState: () => "idle",
			awaitRecovery: async () => {},
			reconnectWindowOpen: () => false,
			reconnect,
			now: () => 1_000,
		});

		expect(outcome).toMatchObject({ result: "failed", reason: "start_failed" });
		expect(start).toHaveBeenCalledTimes(1);
		expect(prepare).toHaveBeenCalledWith("203.0.113.1");
		// Refused before the sender is spawned.
		expect(spawn).not.toHaveBeenCalled();
		expect(released).toHaveBeenCalledTimes(1);
		expect(reconnect).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(Function),
			{ cause: "local" },
		);
		expect(warn.mock.calls).toContainEqual([
			"stream restoration attempt failed",
			expect.objectContaining({ code: "ip_list_write_failed" }),
		]);
		expect(broadcast.mock.calls.map(([name]) => name)).toEqual([
			"stream_recovery_failed",
		]);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
});

describe("a refused restoration releases the adapter holders", () => {
	test.each(["preparation", "publication, then stopped", "launch"] as const)(
		"refused at %s",
		async (stage) => {
			plant();
			const released = spyOn(leases, "closeAdapterLeases");
			const spies = [
				released,
				spyOn(streaming, "validateConfig").mockResolvedValue({
					pipeline: {} as never,
					srtlaAddr: "203.0.113.1",
					srtlaPort: 5000,
					streamid: "constructed",
				}),
				spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
					async () => {
						if (stage === "preparation") throw new Error("no address list");
						if (stage === "publication, then stopped") {
							noteOperatorStopIntent();
						}
						return PUBLISHED;
					},
				),
				spyOn(launch, "startStream").mockResolvedValue({
					success: false,
					error: "refused",
					reason: "refused",
					phase: "spawn-sender",
				}),
				spyOn(orchestrator, "startStreamSession").mockImplementation(
					async (request) => {
						const refusal = await request
							.launch({ attemptId: "restore" } as never)
							.then(
								() => undefined,
								(error: unknown) => error,
							);
						// A failed result carries the launcher's typed failure.
						return {
							result: "failed",
							attemptId: "restore",
							failure: (refusal as StreamStartFailure).failure,
						} as never;
					},
				),
			];
			try {
				await runStreamRestoration({
					marker: markerDeps(),
					runtimeState: async () => "idle",
					lifecycleState: () => "idle",
					awaitRecovery: async () => {},
					// The reconnect window is not under test: no retry reopens holders.
					reconnect: async () => false,
					publish: () => {},
					now: () => 1_000,
				});
				expect(released).toHaveBeenCalledTimes(1);
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		},
	);

	test("a retried launch holds the published adapters again without republishing", async () => {
		plant();
		const lo = fs.statSync("/proc/thread-self/net/dev_snmp6/lo", {
			bigint: true,
		});
		leases.setAdapterKindResolverForTest(() => "wifi");
		let generation = 0;
		let attempts = 0;
		let prepares = 0;
		const spies = [
			spyOn(streaming, "validateConfig").mockResolvedValue({
				pipeline: {} as never,
				srtlaAddr: "203.0.113.1",
				srtlaPort: 5000,
				streamid: "constructed",
			}),
			spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
				async () => {
					prepares++;
					await leases.captureAdapterLeases(++generation, [
						{ ip: "127.0.0.1", iface: "lo", linkId: "lnk_a" },
					]);
					return PUBLISHED;
				},
			),
			spyOn(launch, "startStream").mockImplementation(async () => {
				if (attempts++ > 0) return { success: true };
				// What a refused engine start does: telemetry is rolled back.
				await leases.closeAdapterLeases();
				return {
					success: false,
					error: "refused",
					reason: "refused",
					phase: "connect",
				};
			}),
			spyOn(orchestrator, "startStreamSession").mockImplementation(
				async (request) => {
					await request
						.launch({ attemptId: "restore" } as never)
						.catch(() => {});
					await request.launch({ attemptId: "restore" } as never);
					return { result: "started" } as never;
				},
			),
		];
		try {
			await runStreamRestoration({
				marker: markerDeps(),
				runtimeState: async () => "idle",
				lifecycleState: () => "idle",
				awaitRecovery: async () => {},
				publish: () => {},
				now: () => 1_000,
			});
			leases.bindAdapterLeasesToSender(7);
			const proof = {
				generation: "1",
				dev: String(lo.dev),
				inode: String(lo.ino),
				ifindex: "1",
				birth_map: String(generation),
			};
			const row = { link_id: "lnk_a", iface: "lo", bind_observation: proof };
			await leases.confirmAdapterLeases([row], async () => ({
				mode: "enhanced",
				sender_pid: 7,
				links: [{ ...row, conn_id: 0 } as never],
			}));
			expect(attempts).toBe(2);
			// Rewriting the files for labels could leave them half-updated.
			expect(prepares).toBe(1);
			expect(leases.wireLinkPresentation(row, false).verified_kind).toBe(
				"wifi",
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
			leases.setAdapterKindResolverForTest(null);
			await leases.closeAdapterLeases();
		}
	});

	test.each(["preparation", "publication", "launch"] as const)(
		"cancelled at %s, it leaves a newer start's holders alone",
		async (stage) => {
			plant();
			const lo = fs.statSync("/proc/thread-self/net/dev_snmp6/lo", {
				bigint: true,
			});
			leases.setAdapterKindResolverForTest(() => "wifi");
			let state: LifecycleState = "idle";
			let generation = 0;
			const publish = () =>
				leases.captureAdapterLeases(++generation, [
					{ ip: "127.0.0.1", iface: "lo", linkId: "lnk_a" },
				]);
			// Stop, then a manual Start that publishes before restoration settles.
			const replaced = async () => {
				noteOperatorStopIntent();
				state = "starting";
				await publish();
			};
			const prepare = spyOn(
				preparation,
				"prepareSrtlaIpAddresses",
			).mockImplementation(async () => {
				await publish();
				if (stage === "launch") return PUBLISHED;
				await replaced();
				if (stage === "preparation") throw new Error("overtaken");
				return PUBLISHED;
			});
			// At launch, the Stop and the newer Start come while the sender spawns.
			const spawn = spyOn(launch, "startStream").mockImplementation(
				async () => {
					await replaced();
					return {
						success: false,
						error: "stopped",
						reason: "refused",
						phase: "spawn-sender",
					};
				},
			);
			const spies = [
				spyOn(orchestrator, "getStreamSessionSnapshot").mockImplementation(
					() => ({ state }) as never,
				),
				spyOn(streaming, "validateConfig").mockResolvedValue({
					pipeline: {} as never,
					srtlaAddr: "203.0.113.1",
					srtlaPort: 5000,
					streamid: "constructed",
				}),
				prepare,
				spawn,
				spyOn(srtla, "resolveSrtla").mockResolvedValue("203.0.113.1"),
				spyOn(session, "followNetworkChanges").mockImplementation(() => {}),
				// The admitted launch runs: publication is the session's own step.
				spyOn(orchestrator, "startStreamSession").mockImplementation(
					async (request) => {
						await request
							.launch({ attemptId: "restore", generation: 93 } as never)
							.catch(() => {});
						return { result: "cancelled" } as never;
					},
				),
			];
			try {
				await runStreamRestoration({
					marker: markerDeps(),
					runtimeState: async () => "idle",
					lifecycleState: () => "idle",
					awaitRecovery: async () => {},
					publish: () => {},
					now: () => 1_000,
				});
				leases.bindAdapterLeasesToSender(7);
				const row = {
					link_id: "lnk_a",
					iface: "lo",
					bind_observation: {
						generation: "1",
						dev: String(lo.dev),
						inode: String(lo.ino),
						ifindex: "1",
						birth_map: String(generation),
					},
				};
				await leases.confirmAdapterLeases([row], async () => ({
					mode: "enhanced",
					sender_pid: 7,
					links: [{ ...row, conn_id: 0 } as never],
				}));
				expect(leases.wireLinkPresentation(row, false).verified_kind).toBe(
					"wifi",
				);
				expect(prepare).toHaveBeenCalledTimes(1);
				// Overtaken before the sender, nothing is spawned.
				expect(spawn).toHaveBeenCalledTimes(stage === "launch" ? 1 : 0);
			} finally {
				for (const spy of spies) spy.mockRestore();
				leases.setAdapterKindResolverForTest(null);
				await leases.closeAdapterLeases();
			}
		},
	);
});

describe("a launch the engine cancelled after its deadline", () => {
	test("it is a cancellation: the attempt is spent quietly and no window retries it", async () => {
		plant();
		let reconnects = 0;
		const published: RestorationRunOutcome[] = [];
		const spies = [
			spyOn(streaming, "validateConfig").mockResolvedValue({
				pipeline: {} as never,
				srtlaAddr: "203.0.113.1",
				srtlaPort: 5000,
				streamid: "constructed",
			}),
			spyOn(preparation, "prepareSrtlaIpAddresses").mockResolvedValue(
				PUBLISHED,
			),
			spyOn(orchestrator, "startStreamSession").mockImplementation(
				async (request) => {
					// The session keeps the deadline's failure and says the engine
					// had ended the Start by the time the launch settled.
					request.onEngineCancelled?.();
					return {
						result: "failed",
						attemptId: "restore",
						failure: {
							attemptId: "restore",
							phase: "connect",
							class: "start_timeout",
							code: "start_attempt_deadline",
							retriable: false,
						},
					};
				},
			),
		];
		try {
			const outcome = await runStreamRestoration({
				marker: markerDeps(),
				runtimeState: async () => "idle",
				lifecycleState: () => "idle",
				awaitRecovery: async () => {},
				reconnect: async () => {
					reconnects++;
					return true;
				},
				reconnectWindowOpen: () => false,
				publish: (result) => published.push(result),
				now: () => 1_000,
			});
			expect(outcome).toEqual({ result: "blocked", reason: "start_cancelled" });
			expect(reconnects).toBe(0);
			expect(published).toEqual([]);
			expect(onDisk()?.attempt).toMatchObject({ outcome: "cancelled" });
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	test("the session's terminal report raises no failure notice for it", async () => {
		plant();
		const deadline = Promise.withResolvers<() => void>();
		const engineAnswer = Promise.withResolvers<void>();
		const session = createStreamSessionOrchestrator({
			createAttemptId: () => "restore",
			initialLiveness: () => "idle",
			setStreamingStatus: () => {},
			queryRuntime: async () => "idle",
			stopRuntime: async () => {},
			reportTerminalFailure: reportStartTerminalFailure,
			retryPolicy: {
				maxAttempts: 1,
				totalBudgetMs: 30_000,
				baseDelayMs: 1,
				maxDelayMs: 1,
				attemptTimeoutMs: 10_000,
			},
			scheduleLaunchDeadline: (run, ms) => {
				if (ms === 10_000) deadline.resolve(run);
				return setTimeout(run, ms);
			},
		});
		const broadcast = spyOn(
			notifications,
			"notificationBroadcast",
		).mockImplementation(() => {});
		const spies = [
			broadcast,
			spyOn(streaming, "validateConfig").mockResolvedValue({
				pipeline: {} as never,
				srtlaAddr: "203.0.113.1",
				srtlaPort: 5000,
				streamid: "constructed",
			}),
			spyOn(preparation, "prepareSrtlaIpAddresses").mockResolvedValue(
				PUBLISHED,
			),
			spyOn(orchestrator, "startStreamSession").mockImplementation((request) =>
				session.start({
					...request,
					// The engine's cancellation lands after the launch deadline.
					launch: async ({ attemptId }) => {
						await engineAnswer.promise;
						throw new StreamStartCancelled(
							{
								attemptId,
								phase: "start-rpc",
								class: "engine_internal",
								retriable: false,
							},
							"unknown",
							true,
						);
					},
				}),
			),
		];
		try {
			const restoring = runStreamRestoration({
				marker: markerDeps(),
				runtimeState: async () => "idle",
				lifecycleState: () => "idle",
				awaitRecovery: async () => {},
				reconnectWindowOpen: () => false,
				publish: () => {},
				now: () => 1_000,
			});
			(await deadline.promise)();
			engineAnswer.resolve();
			expect(await restoring).toEqual({
				result: "blocked",
				reason: "start_cancelled",
			});
			expect(broadcast.mock.calls.map(([name]) => name)).not.toContain(
				"stream_start_failed",
			);
		} finally {
			engineAnswer.resolve();
			for (const spy of spies) spy.mockRestore();
		}
	});
});

describe("a restored stream keeps following network changes", () => {
	test.each(["live", "refused", "retired"] as const)(
		"a network change after a %s restoration",
		async (outcome) => {
			plant();
			let changed = false;
			const prepare = spyOn(
				preparation,
				"prepareSrtlaIpAddresses",
			).mockImplementation(async () => ({ ok: true, changed }) as never);
			const reload = spyOn(srtla, "restartSrtla").mockImplementation(() => {});
			const start = spyOn(launch, "startStream").mockResolvedValue(
				outcome === "refused"
					? {
							success: false,
							error: "refused",
							reason: "refused",
							phase: "spawn-sender",
						}
					: { success: true },
			);
			const spies = [
				prepare,
				reload,
				start,
				spyOn(streaming, "getIsStreaming").mockReturnValue(true),
				spyOn(streaming, "validateConfig").mockResolvedValue({
					pipeline: {} as never,
					srtlaAddr: "receiver.example",
					srtlaPort: 5000,
					streamid: "constructed",
				}),
				// The receiver name resolves to a private address; the sender gets it.
				spyOn(srtla, "resolveSrtla").mockResolvedValue("10.20.30.40"),
				spyOn(orchestrator, "startStreamSession").mockImplementation(
					async (request) => {
						const refusal = await request
							.launch({ attemptId: "restore", generation: 91 } as never)
							.then(
								() => undefined,
								(error: unknown) => error,
							);
						if (outcome !== "refused") return { result: "started" } as never;
						// The launcher refuses with a typed failure, as the orchestrator reports it.
						expect(refusal).toBeInstanceOf(StreamStartFailure);
						return {
							result: "failed",
							attemptId: "restore",
							failure: (refusal as StreamStartFailure).failure,
						} as never;
					},
				),
			];
			try {
				const restored = await runStreamRestoration({
					marker: markerDeps(),
					runtimeState: async () => "idle",
					lifecycleState: () => "idle",
					awaitRecovery: async () => {},
					// The reconnect window is not under test; whether an earlier test
					// built it must not change this outcome.
					reconnect: async () => false,
					publish: () => {},
					now: () => 1_000,
				});
				expect(restored).toMatchObject(
					outcome === "refused"
						? { result: "failed", reason: "start_failed" }
						: { result: "recovered" },
				);
				expect(prepare.mock.calls[0]?.[0]).toBe("receiver.example");
				expect(start.mock.calls[0]?.[1]).toBe("10.20.30.40");
				// The bond was prepared for the saved receiver name, after the
				// relay-selection guard and the receiver selection arguments.
				expect(start.mock.calls[0]?.[11]).toBe("receiver.example");
				if (outcome === "retired") {
					await session.retireGenerationResources(91);
				}
				prepare.mockClear();
				changed = true;
				triggerNetworkInterfacesChange();
				await new Promise<void>((resolve) => setImmediate(resolve));

				const follows = outcome === "live" ? 1 : 0;
				expect(prepare).toHaveBeenCalledTimes(follows);
				expect(reload).toHaveBeenCalledTimes(follows);
				// The follower refreshes for the endpoint the sender was given.
				for (const [address] of prepare.mock.calls)
					expect(address).toBe("10.20.30.40");
			} finally {
				await session.retireGenerationResources(91);
				for (const spy of spies) spy.mockRestore();
			}
		},
	);
});

describe("decideStreamRestoration — every gate blocks on its own", () => {
	test("all gates satisfied — and only then — restores", () => {
		expect(decideStreamRestoration(eligible)).toEqual({ action: "restore" });
	});

	test("a streaming engine is ADOPTED, never restored (the singleton rule)", () => {
		expect(
			decideStreamRestoration({ ...eligible, runtimeState: "streaming" }),
		).toEqual({ action: "adopt" });
	});

	test("adoption does not need a marker — a backend-only restart still adopts", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				marker: undefined,
				runtimeState: "streaming",
			}),
		).toEqual({ action: "adopt" });
	});

	test("adoption OUTRANKS a marker that has already been attempted", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				runtimeState: "streaming",
				marker: {
					...eligible.marker,
					attempt: {
						outcome: "failed",
						at: 5,
						elapsedMs: 5,
						withinBound: true,
					},
				},
			}),
		).toEqual({ action: "adopt" });
	});

	test("no marker blocks", () => {
		expect(decideStreamRestoration({ ...eligible, marker: undefined })).toEqual(
			{ action: "blocked", reason: "no_marker" },
		);
	});

	test("a RECOVERED attempt blocks — one shot means one, in both directions", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				marker: {
					...eligible.marker,
					attempt: {
						outcome: "recovered",
						at: 5,
						elapsedMs: 900,
						withinBound: true,
					},
				},
			}),
		).toEqual({ action: "blocked", reason: "already_attempted" });
	});

	test("a FAILED attempt blocks", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				marker: {
					...eligible.marker,
					attempt: {
						outcome: "failed",
						reason: "start_failed",
						at: 5,
						elapsedMs: 900,
						withinBound: true,
					},
				},
			}),
		).toEqual({ action: "blocked", reason: "already_attempted" });
	});

	test("a planned shutdown blocks", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				marker: {
					...eligible.marker,
					plannedShutdown: { reason: "software_update", at: 5 },
				},
			}),
		).toEqual({ action: "blocked", reason: "planned_shutdown" });
	});

	test("a boot_id mismatch blocks — a reboot NEVER auto-restarts a stream", () => {
		expect(
			decideStreamRestoration({ ...eligible, currentBootId: BOOT_B }),
		).toEqual({ action: "blocked", reason: "boot_id_mismatch" });
	});

	test("an UNREADABLE boot id fails closed, exactly like a mismatch", () => {
		expect(
			decideStreamRestoration({ ...eligible, currentBootId: undefined }),
		).toEqual({ action: "blocked", reason: "boot_id_mismatch" });
	});

	test("an unknown runtime state waits inside the sub-deadline", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				runtimeState: "unknown",
				elapsedMs: 9_999,
				unknownDeadlineMs: 10_000,
			}),
		).toEqual({ action: "wait", reason: "runtime_state_unknown" });
	});

	test("an unknown runtime state at the sub-deadline is TERMINAL", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				runtimeState: "unknown",
				elapsedMs: 10_000,
				unknownDeadlineMs: 10_000,
			}),
		).toEqual({ action: "give_up", reason: "runtime_state_unknown" });
	});

	test("a busy lifecycle waits rather than racing a config-change transaction", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				lifecycleState: "reconfiguring",
				elapsedMs: 500,
			}),
		).toEqual({ action: "wait", reason: "lifecycle_busy" });
	});

	test("a lifecycle that never frees up is terminal too", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				lifecycleState: "reconfiguring",
				elapsedMs: 10_000,
			}),
		).toEqual({ action: "give_up", reason: "lifecycle_busy" });
	});

	test("a decidable refusal is settled BEFORE any polling is spent on it", () => {
		expect(
			decideStreamRestoration({
				...eligible,
				runtimeState: "unknown",
				currentBootId: BOOT_B,
				elapsedMs: 0,
			}),
		).toEqual({ action: "blocked", reason: "boot_id_mismatch" });
	});
});

describe("the marker on disk", () => {
	test("arming records the config snapshot and the current boot", () => {
		expect(
			armStreamRestoration({
				marker: markerDeps(),
				captureConfig: () => SAMPLE_CONFIG,
				now: () => 4_242,
			}),
		).toBe(true);

		const marker = onDisk();
		expect(marker?.bootId).toBe(BOOT_A);
		expect(marker?.armedAt).toBe(4_242);
		expect(marker?.config).toMatchObject(SAMPLE_CONFIG);
		expect(marker?.attempt).toBeUndefined();
	});

	test("no readable boot id arms NOTHING — failing closed costs a restoration, failing open restarts across a power cycle", () => {
		bootId = undefined;
		expect(
			armStreamRestoration({
				marker: markerDeps(),
				captureConfig: () => SAMPLE_CONFIG,
			}),
		).toBe(false);
		expect(fs.existsSync(markerPath)).toBe(false);
	});

	test("an engine session id may be RECORDED but is never a gate", () => {
		armStreamRestoration({
			marker: markerDeps(),
			captureConfig: () => SAMPLE_CONFIG,
			diagnostics: { engineSessionId: "cs-1", origin: "ui" },
		});
		const marker = onDisk();
		expect(marker?.diagnostics?.engineSessionId).toBe("cs-1");

		// The same id from a RESTARTED engine names a different session (the ids
		// are process-local counters), so the decision must be identical with and
		// without it.
		expect(
			decideStreamRestoration({
				...eligible,
				marker: marker as ArmedStreamMarker,
			}),
		).toEqual({ action: "restore" });
	});

	test("an unreadable marker is discarded rather than trusted", () => {
		fs.writeFileSync(markerPath, "{not json");
		expect(onDisk()).toBeUndefined();
		expect(fs.existsSync(markerPath)).toBe(false);
	});

	test("the snapshot carries no credential fields", () => {
		armStreamRestoration({
			marker: markerDeps(),
			captureConfig: () =>
				({
					...SAMPLE_CONFIG,
					password_hash: "$2b$10$nope",
					ssh_pass: "hunter2",
					remote_key: "v4.public.nope",
				}) as unknown as ArmedStreamConfig,
		});
		const raw = fs.readFileSync(markerPath, "utf8");
		expect(raw).not.toContain("hunter2");
		expect(raw).not.toContain("password_hash");
		expect(raw).not.toContain("remote_key");
	});
});

describe("the stop-cause table", () => {
	const causes: Array<[StreamStopCause, "cleared" | "preserved"]> = [
		["operator", "cleared"],
		["engine_loss", "preserved"],
		["reconfigure", "preserved"],
	];

	for (const [cause, expected] of causes) {
		test(`cause=${cause} leaves the marker ${expected}`, () => {
			plant();
			noteStreamStopped(cause, markerDeps());
			expect(onDisk() === undefined ? "cleared" : "preserved").toBe(expected);
		});
	}

	test("an operator stop with no marker is a clean no-op", () => {
		expect(() => noteStreamStopped("operator", markerDeps())).not.toThrow();
		expect(fs.existsSync(markerPath)).toBe(false);
	});
});

describe("planned-shutdown suppression", () => {
	test("it is stamped onto an armed marker", () => {
		plant();
		expect(
			notePlannedShutdown("software_update", {
				marker: markerDeps(),
				now: () => 77,
			}),
		).toBe(true);
		expect(onDisk()?.plannedShutdown).toEqual({
			reason: "software_update",
			at: 77,
		});
	});

	test("with nothing armed there is nothing to suppress — and no orphan flag left behind", () => {
		expect(notePlannedShutdown("reboot", { marker: markerDeps() })).toBe(false);
		expect(fs.existsSync(markerPath)).toBe(false);
	});

	test("it never overwrites the first suppression reason", () => {
		plant();
		notePlannedShutdown("software_update", {
			marker: markerDeps(),
			now: () => 1,
		});
		notePlannedShutdown("reboot", { marker: markerDeps(), now: () => 2 });
		expect(onDisk()?.plannedShutdown?.reason).toBe("software_update");
	});

	test("the next armed stream starts from a clean marker", () => {
		plant({ plannedShutdown: { reason: "software_update", at: 1 } });
		armStreamRestoration({
			marker: markerDeps(),
			captureConfig: () => SAMPLE_CONFIG,
		});
		expect(onDisk()?.plannedShutdown).toBeUndefined();
	});
});

type RunHarness = {
	readonly deps: Partial<StreamRestorationDeps>;
	readonly launches: ArmedStreamConfig[];
	readonly published: RestorationRunOutcome[];
	readonly waits: number[];
	/** Each launch's `current`, read when it ran. */
	readonly launchCurrent: boolean[];
	/** Whether each launch was quiet (the reconnect window's). */
	readonly launchQuiet: boolean[];
	/** What the reconnect window was handed, with the run's `current`. */
	readonly handed: Array<{
		retry: RestorationRetry;
		receiver: () => string | undefined;
		rearm: () => void;
		current: () => boolean;
		cause: string;
	}>;
	/** Opens or closes a reconnect window for the next run. */
	readonly setWindowOpen: (open: boolean) => void;
};

function harness(options: {
	runtimeStates?: EngineRuntimeState[];
	lifecycleStates?: LifecycleState[];
	launchOutcome?: RestorationLaunchOutcome;
	launchOutcomes?: RestorationLaunchOutcome[];
	stepMs?: number;
	/** Whether the reconnect window takes a failed attempt over (default no). */
	reconnect?: boolean | (() => Promise<boolean>);
	windowOpen?: boolean;
	onLaunch?: () => void;
	onRuntimeState?: () => void;
}): RunHarness {
	const launches: ArmedStreamConfig[] = [];
	const launchCurrent: boolean[] = [];
	const launchQuiet: boolean[] = [];
	const handed: RunHarness["handed"] = [];
	let windowOpen = options.windowOpen ?? false;
	const outcomes = [...(options.launchOutcomes ?? [])];
	const published: RestorationRunOutcome[] = [];
	const waits: number[] = [];
	const runtimeStates = [...(options.runtimeStates ?? ["idle"])];
	const lifecycleStates = [...(options.lifecycleStates ?? ["idle"])];
	const step = options.stepMs ?? 1_000;
	let clock = 0;

	return {
		launches,
		published,
		waits,
		launchCurrent,
		launchQuiet,
		handed,
		setWindowOpen: (open) => {
			windowOpen = open;
		},
		deps: {
			marker: markerDeps(),
			runtimeState: async () => {
				options.onRuntimeState?.();
				return (
					runtimeStates.length > 1 ? runtimeStates.shift() : runtimeStates[0]
				) as EngineRuntimeState;
			},
			lifecycleState: () =>
				(lifecycleStates.length > 1
					? lifecycleStates.shift()
					: lifecycleStates[0]) as LifecycleState,
			launch: async (config, current, launchOptions) => {
				launches.push(config);
				launchQuiet.push(launchOptions?.quiet === true);
				options.onLaunch?.();
				launchCurrent.push(current());
				return outcomes.shift() ?? options.launchOutcome ?? { ok: true };
			},
			reconnect: async (handOver, current, failure) => {
				handed.push({
					retry: handOver.start,
					receiver: handOver.receiver,
					rearm: handOver.rearm,
					current,
					cause: failure.cause,
				});
				const take = options.reconnect ?? false;
				return typeof take === "function" ? take() : take;
			},
			reconnectWindowOpen: () => windowOpen,
			publish: (outcome) => published.push(outcome),
			wait: async (ms) => {
				waits.push(ms);
				clock += step;
			},
			now: () => clock,
			logger: { info: () => {}, warn: () => {} },
			pollIntervalMs: 1_000,
			unknownDeadlineMs: 10_000,
			// Already lowered: this suite is about the marker gates, and the
			// barrier's own semantics have their own suite.
			awaitRecovery: () => Promise.resolve(),
		},
	};
}

describe("the runner — adopt vs restore vs neither", () => {
	test("an idle engine with an armed marker restores EXACTLY once", async () => {
		plant();
		const h = harness({});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome.result).toBe("recovered");
		expect(h.launches).toHaveLength(1);
		expect(h.launches[0]).toMatchObject(SAMPLE_CONFIG);
		expect(h.published).toEqual([{ result: "recovered", elapsedMs: 0 }]);
		expect(onDisk()?.attempt?.outcome).toBe("recovered");
	});

	test("a SECOND run can never retry — the terminal state is the one-shot", async () => {
		plant();
		const first = harness({});
		await runStreamRestoration(first.deps);
		const second = harness({});
		const outcome = await runStreamRestoration(second.deps);

		expect(outcome).toEqual({ result: "blocked", reason: "already_attempted" });
		expect(second.launches).toHaveLength(0);
	});

	test("a same-boot runner cannot repeat a deferred attempt claimed before a backend restart", async () => {
		plant({
			deferredUntilIdle: true,
			attempt: {
				outcome: "started",
				at: 2_000,
				elapsedMs: 0,
				withinBound: true,
			},
		});
		const restarted = harness({});

		expect(await runStreamRestoration(restarted.deps)).toEqual({
			result: "blocked",
			reason: "already_attempted",
		});
		expect(restarted.launches).toHaveLength(0);
		expect(onDisk()?.attempt?.outcome).toBe("started");
	});

	test("a FAILED attempt is just as terminal as a successful one", async () => {
		plant();
		const first = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
		});
		const failed = await runStreamRestoration(first.deps);
		expect(failed).toEqual({
			result: "failed",
			reason: "start_failed",
			elapsedMs: 0,
		});
		expect(onDisk()?.attempt).toMatchObject({
			outcome: "failed",
			reason: "start_failed",
		});

		const second = harness({});
		await runStreamRestoration(second.deps);
		expect(second.launches).toHaveLength(0);
	});

	test("a SUCCESSFUL restoration re-arms for the NEXT engine death (board-found)", async () => {
		// The restored session is a NEW commitment, and the orchestrator's outcome
		// gate arms a fresh marker for it. Retiring that fresh marker would leave a
		// live stream with no attempt left, so the SECOND crash of a long broadcast
		// would be unrecoverable. Measured on a board before this was fixed:
		// SIGKILL #1 restored in 11.5 s, #2 and #3 did nothing at all.
		plant();
		const h = harness({});
		const rearm = { ...h.deps };
		rearm.launch = async (config) => {
			h.launches.push(config);
			// What the real launch does: a committed start arms a fresh marker.
			armStreamRestoration({
				marker: markerDeps(),
				captureConfig: () => SAMPLE_CONFIG,
				now: () => 99_999,
			});
			return { ok: true };
		};

		expect((await runStreamRestoration(rearm)).result).toBe("recovered");

		const after = onDisk();
		expect(after?.armedAt).toBe(99_999);
		expect(after?.attempt).toBeUndefined();

		// …and the next engine death gets its own single attempt.
		const next = harness({});
		expect((await runStreamRestoration(next.deps)).result).toBe("recovered");
		expect(next.launches).toHaveLength(1);
	});

	test("a still-streaming engine is adopted and the marker is left ALONE", async () => {
		plant();
		const h = harness({ runtimeStates: ["streaming"] });
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome).toEqual({ result: "adopted" });
		expect(h.launches).toHaveLength(0);
		// No attempt is burned: the session never ended, so nothing was recovered
		// and nothing failed.
		expect(onDisk()?.attempt).toBeUndefined();
	});

	test("unknown that RESOLVES to idle inside the window restores", async () => {
		plant();
		const h = harness({
			runtimeStates: ["unknown", "unknown", "idle"],
		});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome.result).toBe("recovered");
		expect(h.waits).toEqual([1_000, 1_000]);
		expect(h.launches).toHaveLength(1);
	});

	test("unknown that RESOLVES to streaming inside the window adopts", async () => {
		plant();
		const h = harness({ runtimeStates: ["unknown", "streaming"] });
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome).toEqual({ result: "adopted" });
		expect(h.launches).toHaveLength(0);
		expect(onDisk()?.attempt).toBeUndefined();
	});

	test("unknown for the WHOLE window is terminal, and does not re-arm later", async () => {
		plant();
		const h = harness({ runtimeStates: ["unknown"] });
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome).toMatchObject({
			result: "failed",
			reason: "runtime_state_unknown",
		});
		expect(h.launches).toHaveLength(0);
		expect(onDisk()?.attempt).toMatchObject({
			outcome: "failed",
			reason: "runtime_state_unknown",
		});

		const later = harness({});
		expect(await runStreamRestoration(later.deps)).toEqual({
			result: "blocked",
			reason: "already_attempted",
		});
		expect(later.launches).toHaveLength(0);
	});

	test("a restoration WAITS for an in-flight config change instead of racing it", async () => {
		plant();
		const h = harness({
			lifecycleStates: ["reconfiguring", "reconfiguring", "idle"],
		});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome.result).toBe("recovered");
		expect(h.waits).toHaveLength(2);
		expect(h.launches).toHaveLength(1);
	});

	test("a boot_id mismatch launches nothing and retires the dead marker", async () => {
		plant({ bootId: BOOT_B });
		const h = harness({});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome).toEqual({ result: "blocked", reason: "boot_id_mismatch" });
		expect(h.launches).toHaveLength(0);
		expect(fs.existsSync(markerPath)).toBe(false);
	});

	test("a planned shutdown launches nothing and burns no attempt", async () => {
		plant({ plannedShutdown: { reason: "software_update", at: 5 } });
		const h = harness({});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome).toEqual({ result: "blocked", reason: "planned_shutdown" });
		expect(h.launches).toHaveLength(0);
		expect(onDisk()?.attempt).toBeUndefined();
	});

	test("an operator stop before the engine dies means there is nothing to restore", async () => {
		plant();
		noteStreamStopped("operator", markerDeps());
		const h = harness({});

		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "no_marker",
		});
		expect(h.launches).toHaveLength(0);
	});

	test("overlapping triggers JOIN one run rather than launching twice", async () => {
		plant();
		const h = harness({});
		const [a, b] = await Promise.all([
			runStreamRestoration(h.deps),
			runStreamRestoration(h.deps),
		]);

		expect(a).toEqual(b);
		expect(h.launches).toHaveLength(1);
	});

	test("the elapsed time is recorded against the declared bound, both ways", async () => {
		plant();
		const slow = harness({
			runtimeStates: ["unknown", "idle"],
			stepMs: 45_000,
		});
		await runStreamRestoration(slow.deps);

		const attempt = onDisk()?.attempt;
		expect(attempt?.elapsedMs).toBe(45_000);
		expect(attempt?.withinBound).toBe(false);
		expect(RESTORATION_BOUND_MS).toBe(30_000);
	});
});

describe("a failed attempt goes on in the reconnect window", () => {
	test("a start that failed is handed over, and the window retries the same snapshot", async () => {
		plant();
		const h = harness({
			launchOutcomes: [
				{ ok: false, reason: "start_failed" },
				{ ok: false, reason: "start_failed" },
				{ ok: true },
			],
			reconnect: true,
		});
		const outcome = await runStreamRestoration(h.deps, "engine_restart");

		expect(outcome).toEqual({
			result: "reconnecting",
			reason: "start_failed",
			elapsedMs: 0,
		});
		// Published once, as handed over: no one-shot failure beside the window.
		expect(h.published).toEqual([outcome]);
		expect(h.handed).toHaveLength(1);
		expect(h.handed[0]?.cause).toBe("remote");
		// The marker is still spent: a later run does not add its own attempt.
		expect(onDisk()?.attempt).toMatchObject({ outcome: "failed" });

		const retry = h.handed[0]?.retry as RestorationRetry;
		expect(await retry(() => true)).toEqual({ result: "start_failed" });
		expect(await retry(() => true)).toEqual({ result: "started" });
		expect(h.launches).toHaveLength(3);
		for (const launched of h.launches)
			expect(launched).toMatchObject(SAMPLE_CONFIG);
		// The run's own attempt says why it failed; the window's retries
		// leave that to the window's status.
		expect(h.launchQuiet).toEqual([false, true, true]);
	});

	test("no link left at the attempt is handed over as such; any other refusal before the start is the snapshot's own", async () => {
		// `no_available_network_connections` is thrown before the start, by the
		// link preparation: the launch says so instead of leaving the window to
		// guess from links it samples later.
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "config_invalid", noLink: true },
			reconnect: true,
		});
		expect((await runStreamRestoration(h.deps)).result).toBe("reconnecting");
		expect(h.handed.map((handed) => handed.cause)).toEqual(["no_link"]);
		plant();
		const invalid = harness({
			launchOutcome: { ok: false, reason: "config_invalid" },
			reconnect: true,
		});
		await runStreamRestoration(invalid.deps);
		expect(invalid.handed.map((handed) => handed.cause)).toEqual(["local"]);
	});

	test("the window gets the receiver the launch resolved, and rearms with the snapshot, not the saved config", async () => {
		plant();
		const h = harness({
			launchOutcome: {
				ok: false,
				reason: "start_failed",
				receiver: "relay.example.net",
			},
			reconnect: true,
		});
		await runStreamRestoration(h.deps);
		// A selected relay overrides the snapshot's own address.
		expect(h.handed[0]?.receiver()).toBe("relay.example.net");
		plant();
		const unresolved = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
			reconnect: true,
		});
		await runStreamRestoration(unresolved.deps);
		expect(unresolved.handed[0]?.receiver()).toBe(SAMPLE_CONFIG.srtla_addr);
		// The window disarmed restoration when it ran out; Keep trying rearms.
		clearArmedStreamMarker(markerDeps());
		h.handed[0]?.rearm();
		const rearmed = onDisk();
		expect(rearmed?.config).toMatchObject(SAMPLE_CONFIG);
		expect(rearmed?.attempt).toBeUndefined();
	});

	test("while a reconnect window is open, a run launches nothing and leaves the marker alone", async () => {
		plant();
		const h = harness({ windowOpen: true });
		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "reconnect_window",
		});
		expect(h.launches).toHaveLength(0);
		expect(h.published).toEqual([]);
		expect(onDisk()?.attempt).toBeUndefined();
		// The window closed (the stream is back or the streamer stopped it).
		h.setWindowOpen(false);
		expect((await runStreamRestoration(h.deps)).result).toBe("recovered");
	});

	test("each retry's resolved receiver is what the window judges links for next", async () => {
		plant();
		const h = harness({
			launchOutcomes: [
				{ ok: false, reason: "start_failed", receiver: "relay-a.example.net" },
				{ ok: false, reason: "start_failed", receiver: "relay-b.example.net" },
			],
			reconnect: true,
		});
		await runStreamRestoration(h.deps);
		const handed = h.handed[0];
		if (handed === undefined) throw new Error("nothing was handed over");
		expect(handed.receiver()).toBe("relay-a.example.net");
		await handed.retry(() => true);
		expect(handed.receiver()).toBe("relay-b.example.net");
	});

	test("a window that opens during the read that reaches the deadline wins: nothing is spent or published", async () => {
		plant();
		let reads = 0;
		const h = harness({
			runtimeStates: ["unknown"],
			reconnect: true,
			// pollIntervalMs 1 s, unknownDeadlineMs 10 s, one second per wait:
			// the eleventh read is the one a give-up would follow.
			onRuntimeState: () => {
				reads += 1;
				if (reads === 11) h.setWindowOpen(true);
			},
		});
		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "reconnect_window",
		});
		expect(h.launches).toHaveLength(0);
		expect(h.published).toEqual([]);
		expect(onDisk()?.attempt).toBeUndefined();
	});

	test("a window that opens during the run's own launch fences it, and the run stands down", async () => {
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_cancelled" },
			reconnect: true,
			// A connection restart's window opens while the launch prepares.
			onLaunch: () => h.setWindowOpen(true),
		});
		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "reconnect_window",
		});
		// The launch was told not to start, after its last await.
		expect(h.launchCurrent).toEqual([false]);
		expect(h.handed).toHaveLength(0);
		expect(h.published).toEqual([]);
		expect(onDisk()?.attempt).toBeUndefined();
	});

	test("an engine the preview replay could not reach is not a cause on the box", async () => {
		plant();
		const h = harness({
			launchOutcomes: [
				{
					ok: false,
					reason: "start_failed",
					failureClass: "engine_unavailable",
					failureCode: "preview_encode_replay_failed",
				},
				{
					ok: false,
					reason: "start_failed",
					failureClass: "engine_unavailable",
					failureCode: "preview_encode_replay_failed",
				},
			],
			reconnect: true,
		});
		await runStreamRestoration(h.deps);
		expect(h.handed.map((handed) => handed.cause)).toEqual(["remote"]);
		const retry = h.handed[0]?.retry as RestorationRetry;
		expect(await retry(() => true)).toEqual({ result: "start_failed" });
	});

	test("a retry that fails for a cause on the box says so, so the window stops on its own", async () => {
		plant();
		const h = harness({
			launchOutcomes: [
				{ ok: false, reason: "start_failed", failureClass: "engine_internal" },
				{
					ok: false,
					reason: "start_failed",
					failureClass: "capture_source_unavailable",
				},
				{
					ok: false,
					reason: "start_failed",
					failureClass: "engine_internal",
					failureCode: "preview_encode_replay_failed",
				},
				{ ok: false, reason: "start_failed", failureClass: "engine_internal" },
			],
			reconnect: true,
		});
		await runStreamRestoration(h.deps);
		const retry = h.handed[0]?.retry as RestorationRetry;
		expect(await retry(() => true)).toEqual({
			result: "start_failed",
			local: true,
		});
		expect(await retry(() => true)).toEqual({
			result: "start_failed",
			local: true,
		});
		expect(await retry(() => true)).toEqual({ result: "start_failed" });
	});

	test.each([
		["engine_internal", "remote"],
		["start_timeout", "remote"],
		["engine_unavailable", "remote"],
		["audio_source_unavailable", "local"],
		["capture_source_unavailable", "local"],
		["start_invalid", "local"],
		["modem_transition_active", "local"],
		["recovery_pending", "local"],
	] as const)(
		"a start that failed as %s tells the window its cause is %s",
		async (failureClass, cause) => {
			plant();
			const h = harness({
				launchOutcome: { ok: false, reason: "start_failed", failureClass },
				reconnect: true,
			});
			await runStreamRestoration(h.deps);
			expect(h.handed.map((handed) => handed.cause)).toEqual([cause]);
		},
	);

	test("a start_busy launch keeps the one-shot failure and opens no window", async () => {
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_busy" },
			reconnect: true,
		});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome).toEqual({
			result: "failed",
			reason: "start_busy",
			elapsedMs: 0,
		});
		expect(h.handed).toHaveLength(0);
		expect(h.published).toEqual([outcome]);
	});

	test.each(["starting", "streaming", "reconfiguring"] as const)(
		"a start_busy launch that finds the session %s ends as adopted: nothing published, the attempt spent",
		async (held) => {
			// Another Start took the session after the run judged it idle.
			plant();
			const h = harness({
				lifecycleStates: ["idle", held],
				launchOutcome: { ok: false, reason: "start_busy" },
				reconnect: true,
			});
			expect(await runStreamRestoration(h.deps)).toEqual({ result: "adopted" });
			expect(h.handed).toHaveLength(0);
			expect(h.published).toEqual([]);
			expect(onDisk()?.attempt).toMatchObject({ outcome: "cancelled" });
			expect(onDisk()?.attempt?.reason).toBeUndefined();
			// Still one-shot: a later trigger does not launch it again.
			expect(await runStreamRestoration(h.deps)).toEqual({
				result: "blocked",
				reason: "already_attempted",
			});
			expect(h.launches).toHaveLength(1);
		},
	);

	test("a start_busy launch leaves the marker of the stream that won the session armed", async () => {
		plant();
		const h = harness({
			lifecycleStates: ["idle", "streaming"],
			launchOutcome: { ok: false, reason: "start_busy" },
			// The other Start committed while this launch was refused.
			onLaunch: () => plant({ armedAt: 2_000 }),
		});
		expect(await runStreamRestoration(h.deps)).toEqual({ result: "adopted" });
		expect(onDisk()).toMatchObject({ armedAt: 2_000 });
		expect(onDisk()?.attempt).toBeUndefined();
	});

	test.each(["idle", "reconciling", "stopping", "stop_failed"] as const)(
		"a start_busy launch that finds the session %s is a failure",
		async (state) => {
			plant();
			const h = harness({
				lifecycleStates: ["idle", state],
				launchOutcome: { ok: false, reason: "start_busy" },
			});
			const outcome = await runStreamRestoration(h.deps);
			expect(outcome).toMatchObject({ result: "failed", reason: "start_busy" });
			expect(h.published).toEqual([outcome]);
			expect(onDisk()?.attempt).toMatchObject({
				outcome: "failed",
				reason: "start_busy",
			});
		},
	);

	test("a cancelled launch spends the attempt without a failure: nothing published, no window", async () => {
		// A Stop, another Start, or the engine's own start_cancelled ended it.
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_cancelled" },
			reconnect: true,
		});
		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "start_cancelled",
		});
		expect(h.handed).toHaveLength(0);
		expect(h.published).toEqual([]);
		expect(onDisk()?.attempt).toMatchObject({ outcome: "cancelled" });
		expect(onDisk()?.attempt?.reason).toBeUndefined();
		// Still one-shot: a later trigger does not launch it again.
		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "already_attempted",
		});
		expect(h.launches).toHaveLength(1);
	});

	test("a window that does not take it over leaves the one-shot failure", async () => {
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
			reconnect: false,
		});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome.result).toBe("failed");
		expect(h.published).toEqual([outcome]);
	});

	test("a window that throws while opening leaves the one-shot failure", async () => {
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
			reconnect: () => Promise.reject(new Error("window build failed")),
		});
		const outcome = await runStreamRestoration(h.deps);

		expect(outcome.result).toBe("failed");
		expect(h.published).toEqual([outcome]);
	});

	test("an operator Stop during the attempt opens no window and publishes nothing", async () => {
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
			reconnect: true,
			onLaunch: noteOperatorStopIntent,
		});
		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "start_cancelled",
		});
		expect(h.handed).toHaveLength(0);
		expect(h.published).toEqual([]);
	});

	test("an operator Stop while the window opens wins: nothing is published as reconnecting", async () => {
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
			reconnect: async () => {
				noteOperatorStopIntent();
				return true;
			},
		});
		expect(await runStreamRestoration(h.deps)).toEqual({
			result: "blocked",
			reason: "start_cancelled",
		});
		expect(h.published).toEqual([]);
	});

	test("the window's retry does not start after an operator Stop, nor when the window no longer wants it", async () => {
		plant();
		const h = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
			reconnect: true,
		});
		await runStreamRestoration(h.deps);
		const retry = h.handed[0]?.retry as RestorationRetry;

		await retry(() => false);
		noteOperatorStopIntent();
		await retry(() => true);
		// The run's own attempt, then the window's two: neither may start.
		expect(h.launchCurrent).toEqual([true, false, false]);
	});

	test("a retry whose launch throws reports a failure instead of rejecting", async () => {
		plant();
		let throwing = false;
		const h = harness({
			launchOutcome: { ok: false, reason: "start_failed" },
			reconnect: true,
			onLaunch: () => {
				if (throwing) throw new Error("engine socket gone");
			},
		});
		await runStreamRestoration(h.deps);
		const retry = h.handed[0]?.retry as RestorationRetry;
		throwing = true;
		expect(await retry(() => true)).toEqual({ result: "failed" });
	});
});

describe("coexistence with the apply-now config-change marker (todo 14)", () => {
	test("neither marker reads or writes the other", async () => {
		const inflightPath = join(markerDir, "config.inflight.json");
		const inflight = JSON.stringify({
			attemptId: "att_x",
			startedAt: 1,
			candidate: { resolution: "1080p" },
			previous: { resolution: "720p" },
		});
		fs.writeFileSync(inflightPath, inflight);
		plant();

		const h = harness({});
		await runStreamRestoration(h.deps);

		expect(fs.readFileSync(inflightPath, "utf8")).toBe(inflight);
		expect(onDisk()?.attempt?.outcome).toBe("recovered");
	});

	test("an engine that died mid-transaction leaves BOTH, and both survive to be judged", () => {
		const inflightPath = join(markerDir, "config.inflight.json");
		fs.writeFileSync(inflightPath, "{}");
		plant();
		noteStreamStopped("engine_loss", markerDeps());

		expect(fs.existsSync(inflightPath)).toBe(true);
		expect(onDisk()).toBeDefined();
	});
});

describe("the orchestrator commit + stop seams", () => {
	function build(overrides: Record<string, unknown> = {}) {
		const armed: number[] = [];
		const stops: StreamStopCause[] = [];
		let streaming = false;
		const orchestrator = createStreamSessionOrchestrator({
			createAttemptId: () => "att_test",
			setStreamingStatus: (value) => {
				streaming = value;
			},
			getStreamingStatus: () => streaming,
			stopRuntime: async () => {},
			queryRuntime: async () => "idle",
			onStreamArmed: () => armed.push(1),
			onStreamStopped: (cause) => stops.push(cause),
			...overrides,
		});
		return { orchestrator, armed, stops };
	}

	test("the marker is armed at the outcome gate, once per committed start", async () => {
		const h = build();
		await h.orchestrator.start({ origin: "ui", launch: async () => {} });
		expect(h.armed).toHaveLength(1);
	});

	test("a FAILED start arms nothing", async () => {
		const h = build();
		const result = await h.orchestrator.start({
			origin: "ui",
			launch: async () => {
				throw new Error("nope");
			},
		});
		expect(result.result).toBe("failed");
		expect(h.armed).toHaveLength(0);
	});

	test("ADOPTING an already-running session is not a new commitment", async () => {
		const h = build({ queryRuntime: async () => "streaming" });
		await h.orchestrator.reconcile();
		expect(h.orchestrator.snapshot().state).toBe("streaming");
		expect(h.armed).toHaveLength(0);
	});

	test("a restoration origin is admitted through the same mutex", async () => {
		const h = build();
		const result = await h.orchestrator.start({
			origin: "restoration",
			launch: async () => {},
		});
		expect(result.result).toBe("started");

		const second = await h.orchestrator.start({
			origin: "restoration",
			launch: async () => {},
		});
		expect(second.result).toBe("busy");
	});

	test("every stop reports its cause, including one parked behind a transaction", async () => {
		const h = build({
			changeRuntimeConfig: () => new Promise(() => {}),
			reconfigureDeadlineMs: 20,
			stopDeadlineMs: 10,
		});
		await h.orchestrator.start({ origin: "ui", launch: async () => {} });
		void h.orchestrator.changeConfig({ resolution: "720p" });
		const parked = h.orchestrator.stop("operator");

		expect(h.stops).toEqual(["operator"]);
		await parked;
		// The release replays the SAME cause; a parked operator stop must never
		// come back as something else.
		expect(new Set(h.stops)).toEqual(new Set(["operator"]));
	});

	test("a bookkeeping failure never turns a live stream into a failed start", async () => {
		const h = build({
			onStreamArmed: () => {
				throw new Error("disk full");
			},
		});
		const result = await h.orchestrator.start({
			origin: "ui",
			launch: async () => {},
		});
		expect(result.result).toBe("started");
	});
});

describe("todo 22's retention slot is untouched by a restoration", () => {
	test("a restoration start still routes through the SAME idempotent commit hook", async () => {
		// The slot's own no-move guarantee is proven where it lives
		// (`lost-device-retention.test.ts` → "a restoration re-commit of the SAME
		// configuration NEVER moves the slot"). What matters here is that
		// restoration was not given a private commit path that could bypass it.
		const commits: string[] = [];
		const orchestrator = createStreamSessionOrchestrator({
			createAttemptId: () => "att_test",
			setStreamingStatus: () => {},
			stopRuntime: async () => {},
			queryRuntime: async () => "idle",
			onStreamCommitted: () => commits.push("committed"),
		});
		await orchestrator.start({ origin: "restoration", launch: async () => {} });
		expect(commits).toEqual(["committed"]);
	});
});

describe("holdArmedStreamMarker", () => {
	test("spends the marker armed when it was taken", () => {
		plant();
		const spend = holdArmedStreamMarker(markerDeps());
		spend();
		expect(onDisk()).toBeUndefined();
	});

	test("keeps a newer session's marker", () => {
		plant();
		const spend = holdArmedStreamMarker(markerDeps());
		plant({ armedAt: 2_000 });
		spend();
		expect(onDisk()?.armedAt).toBe(2_000);
	});

	test("keeps a marker rearmed in the same millisecond", () => {
		const options = {
			marker: markerDeps(),
			captureConfig: () => SAMPLE_CONFIG,
			now: () => 1_000,
		};
		armStreamRestoration(options);
		const spend = holdArmedStreamMarker(options.marker);
		armStreamRestoration(options);
		spend();
		expect(onDisk()?.armedAt).toBe(1_001);
	});

	test("keeps a marker that already records its attempt", () => {
		plant({
			attempt: { outcome: "failed", at: 1, elapsedMs: 1, withinBound: true },
		});
		holdArmedStreamMarker(markerDeps())();
		expect(onDisk()?.attempt).toMatchObject({ outcome: "failed" });
	});

	test("arms nothing when no marker was armed", () => {
		const spend = holdArmedStreamMarker(markerDeps());
		plant();
		spend();
		expect(onDisk()?.armedAt).toBe(1_000);
	});
});

describe("clearArmedStreamMarker", () => {
	test("clearing an absent marker is the desired end state, not an error", () => {
		expect(() => clearArmedStreamMarker(markerDeps())).not.toThrow();
	});

	test("a rewrite replaces the previous marker wholesale", () => {
		plant({
			attempt: { outcome: "failed", at: 1, elapsedMs: 1, withinBound: true },
		});
		writeArmedStreamMarker(
			{ armedAt: 9, bootId: BOOT_A, config: SAMPLE_CONFIG },
			markerDeps(),
		);
		expect(onDisk()?.attempt).toBeUndefined();
	});
});
