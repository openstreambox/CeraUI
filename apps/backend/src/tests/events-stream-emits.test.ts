import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { getConfig } from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import * as armed from "../modules/streaming/armed-stream-marker.ts";
import {
	initEngineConnection,
	settleEngineReconnect,
	stopEngineReconnect,
} from "../modules/streaming/engine-reconnect.ts";
import {
	evaluateIndicator,
	reportEngineState,
	resetLifecycleIndicatorState,
} from "../modules/streaming/lifecycle-indicators.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import {
	getStreamLifecycleState,
	seedStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";
import * as reconnectWiring from "../modules/streaming/stream-reconnect-wiring.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import { STREAM_LAUNCH_ORIGINS } from "../modules/streaming/stream-session-contract.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import {
	reportStartRetry,
	reportStartTerminalFailure,
} from "../modules/streaming/stream-start-retry-reporting.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import {
	AUTOSTART_MAX_LINK_ATTEMPTS,
	autoStartStream,
} from "../modules/streaming/streamloop/autostart.ts";
import {
	getPersistentNotifications,
	notificationBroadcast,
	notificationDismiss,
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";

let emit: ReturnType<typeof spyOn<typeof events, "emitEvent">>;
let stopped: ReturnType<typeof spyOn<typeof armed, "noteStreamStopped">>;

beforeEach(() => {
	emit = spyOn(events, "emitEvent").mockImplementation(() => {});
	stopped = spyOn(armed, "noteStreamStopped").mockImplementation(() => {});
	seedStreamLifecycleState("idle");
	resetLifecycleIndicatorState();
});

afterEach(() => {
	stopEngineReconnect();
	resetLifecycleIndicatorState();
	emit.mockRestore();
	stopped.mockRestore();
	seedStreamLifecycleState("idle");
});

function session(overrides: Partial<StreamSessionOrchestratorDeps> = {}) {
	return createStreamSessionOrchestrator({
		...streamSessionProductionDeps,
		// Ownership evidence for adoption is covered elsewhere; these cases
		// adopt a session this process owns.
		canReconcileStreaming: () => true,
		initialLiveness: "idle",
		createAttemptId: () => "event-attempt",
		setStreamingStatus: () => {},
		getStreamingStatus: () => true,
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => ({
			admitted: true,
			lease: { holder: "streaming", release: () => {} },
		}),
		awaitRecovery: async () => {},
		recoveryPending: () => false,
		blockingMutation: () => undefined,
		admitUpdate: async () => ({ allowed: true }),
		// Keep the fixture's launch and adoption from claiming the shared marker.
		ensureShutdownProtection: () => true,
		claimLaunchMarker: () => "claimed" as const,
		markStreamingForOta: () => true,
		confirmStreamingForOta: () => true,
		unmarkStreamingForOta: () => true,
		onStreamCommitted: () => {},
		onStreamArmed: () => {},
		...overrides,
	});
}

test("start then operator stop records the pair with elapsed seconds and preserves marker bookkeeping", async () => {
	const clock = spyOn(Date, "now").mockReturnValue(10_000);
	try {
		const h = session();
		expect(
			await h.start({ origin: "ui", launch: async () => {} }),
		).toMatchObject({
			result: "started",
		});
		clock.mockReturnValue(12_500);
		expect(await h.stop("operator")).toEqual({ result: "stopped" });
		expect(emit.mock.calls).toEqual([
			["stream_started", {}],
			["stream_stopped", { cause: "operator", durationSec: 2.5 }],
		]);
		expect(stopped).toHaveBeenCalledWith("operator");
		expect(getStreamLifecycleState()).toBe("idle");
	} finally {
		clock.mockRestore();
	}
});

test("reconciliation adopts streaming without recording another start", async () => {
	const h = session({ queryRuntime: async () => "streaming" });
	await h.reconcile();
	await h.reconcile();
	expect(getStreamLifecycleState()).toBe("streaming");
	expect(emit.mock.calls).toEqual([]);
});

test("same-state streaming publication does not record a start", () => {
	seedStreamLifecycleState("streaming");
	streamSessionProductionDeps.setLifecycleState?.("streaming");
	expect(emit.mock.calls).toEqual([]);
});

test("stopping an adopted session does not invent an unobserved duration", async () => {
	const h = session({ queryRuntime: async () => "streaming" });
	await h.reconcile();
	await h.stop("engine_loss");
	expect(emit.mock.calls).toEqual([
		["stream_stopped", { cause: "engine_loss" }],
	]);
});

test("a new lifecycle seed forgets a prior session's elapsed time", async () => {
	const clock = spyOn(Date, "now").mockReturnValue(10_000);
	try {
		const prior = session();
		await prior.start({ origin: "ui", launch: async () => {} });
		clock.mockReturnValue(20_000);
		const h = session({ queryRuntime: async () => "streaming" });
		await h.reconcile();
		await h.stop("operator");
		expect(emit.mock.calls.at(-1)).toEqual([
			"stream_stopped",
			{ cause: "operator" },
		]);
	} finally {
		clock.mockRestore();
	}
});

test("repeated Stop does not emit a second stream ended event", async () => {
	const clock = spyOn(Date, "now").mockReturnValue(10_000);
	try {
		const h = session();
		await h.start({ origin: "ui", launch: async () => {} });
		clock.mockReturnValue(20_000);
		await h.stop("operator");
		clock.mockReturnValue(30_000);
		await h.stop("operator");
		expect(emit.mock.calls.at(-1)).toEqual([
			"stream_stopped",
			{ cause: "operator", durationSec: 10 },
		]);
		expect(
			emit.mock.calls.filter(([code]) => code === "stream_stopped"),
		).toHaveLength(1);
	} finally {
		clock.mockRestore();
	}
});

test("a backward wall clock step cannot produce a negative duration", async () => {
	const clock = spyOn(Date, "now").mockReturnValue(10_000);
	try {
		const h = session();
		await h.start({ origin: "ui", launch: async () => {} });
		clock.mockReturnValue(9000);
		await h.stop("operator");
		expect(emit.mock.calls.at(-1)).toEqual([
			"stream_stopped",
			{ cause: "operator", durationSec: 0 },
		]);
	} finally {
		clock.mockRestore();
	}
});

test("terminal launch failure records taxonomy and never records a start", async () => {
	const h = session();
	await h.start({
		origin: "ui",
		launch: async ({ attemptId }) => {
			throw new StreamStartFailure(
				typedStartFailure(attemptId, "start-rpc", "start_invalid", "invalid"),
			);
		},
	});
	expect(emit.mock.calls).toEqual([
		[
			"stream_start_failed",
			{
				class: "start_invalid",
				phase: "start-rpc",
				attempt: 1,
				maxAttempts: 5,
			},
		],
	]);
});

test("terminal capture refusal includes its typed cause and excludes raw diagnostics", () => {
	reportStartTerminalFailure({
		attemptId: "private-attempt",
		class: "capture_source_unavailable",
		phase: "start-rpc",
		captureCause: "no_signal",
		code: "private-code",
		message: "private-destination",
		retry: {
			state: "not_retriable",
			attempt: 2,
			maxAttempts: 4,
			suppressed: false,
		},
	});
	expect(emit.mock.calls).toEqual([
		[
			"stream_start_failed",
			{
				class: "capture_source_unavailable",
				phase: "start-rpc",
				captureCause: "no_signal",
				attempt: 2,
				maxAttempts: 4,
			},
		],
	]);
});

test.each([false, true])(
	"scheduled retry records taxonomy even when notification suppression is %s",
	(suppressed) => {
		reportStartRetry({
			attemptId: "private-attempt",
			class: "engine_unavailable",
			phase: "connect",
			retry: {
				state: "scheduled",
				attempt: 2,
				nextAttempt: 3,
				maxAttempts: 4,
				delayMs: 1000,
				suppressed,
			},
		});
		expect(emit.mock.calls).toEqual([
			[
				"stream_start_retrying",
				{
					class: "engine_unavailable",
					phase: "connect",
					attempt: 2,
					maxAttempts: 4,
				},
			],
		]);
	},
);

test("a terminal diagnostic handed to the retry reporter is not a retry", () => {
	reportStartRetry({
		attemptId: "private-attempt",
		class: "engine_unavailable",
		phase: "connect",
		retry: {
			state: "exhausted",
			attempt: 5,
			maxAttempts: 5,
			suppressed: false,
		},
	});
	expect(emit.mock.calls).toEqual([]);
});

test("failed stop records the failure edge without changing lifecycle", async () => {
	const h = session({
		stopRuntime: async () => {
			throw new Error("stop refused");
		},
	});
	await h.start({ origin: "ui", launch: async () => {} });
	emit.mockClear();
	expect(await h.stop("engine_loss")).toEqual({
		result: "stop_failed",
		reason: "stop refused",
	});
	streamSessionProductionDeps.setLifecycleState?.("stop_failed");
	expect(emit.mock.calls).toEqual([["stream_stop_failed", {}]]);
	expect(getStreamLifecycleState()).toBe("stop_failed");
});

test("an adopted stream's engine loss is logged once after cleanup and observed Idle", async () => {
	let runtime: "streaming" | "unknown" | "idle" = "streaming";
	const retired = Promise.withResolvers<void>();
	const h = session({
		queryRuntime: async () => runtime,
		retireRuntime: () => retired.promise,
	});
	await h.reconcile();
	runtime = "unknown";
	const loss = h.retireLostSession();
	expect(emit.mock.calls).toEqual([]);
	retired.resolve();
	await loss;
	await h.reconcileLostSession(() => true);
	expect(emit.mock.calls).toEqual([]);
	runtime = "idle";
	await h.reconcileLostSession(() => true);
	await h.reconcileLostSession(() => true);
	expect(emit.mock.calls).toEqual([
		["stream_stopped", { cause: "engine_loss" }],
	]);
});

test.each([
	{ phase: "applied", outcome: "streaming" },
	{ phase: "reverted", outcome: "streaming" },
	{ phase: "rollback_failed", outcome: "idle" },
	{
		phase: "rollback_failed",
		reason: "engine_connection_lost",
		outcome: "reconciling",
	},
] as const)(
	"reconfiguration $phase / $outcome records the settled lifecycle",
	async ({ phase, outcome, ...rest }) => {
		const h = session({
			changeRuntimeConfig: async () => ({ phase, ...rest }),
		});
		await h.start({ origin: "ui", launch: async () => {} });
		emit.mockClear();
		await h.changeConfig({ resolution: "720p" });
		expect(emit.mock.calls).toEqual([["stream_reconfigured", { outcome }]]);
	},
);

test.each([
	{ result: "recovered" },
	{ result: "failed", reason: "start_failed" },
	{ result: "reconnecting", reason: "start_failed" },
	{ result: "failed", reason: "runtime_state_unknown" },
	{ result: "adopted" },
	{ result: "blocked" },
] as const)(
	"restoration $result $reason records only terminal attempt outcomes",
	async (scenario) => {
		let marker = JSON.stringify({
			bootId: "same-boot",
			armedAt: 1,
			config: { pipeline: "hdmi" },
		});
		await runStreamRestoration({
			marker: {
				markerPath: "unused",
				readBootId: () => "same-boot",
				readMarker: () => (scenario.result === "blocked" ? undefined : marker),
				writeMarker: (_path, text) => {
					marker = text;
				},
				removeMarker: () => {
					marker = "";
				},
			},
			runtimeState: async () =>
				scenario.result === "adopted"
					? "streaming"
					: "reason" in scenario && scenario.reason === "runtime_state_unknown"
						? "unknown"
						: "idle",
			lifecycleState: () => "idle",
			launch: async () =>
				scenario.result === "failed" || scenario.result === "reconnecting"
					? { ok: false, reason: "start_failed" }
					: { ok: true },
			reconnect: async () => scenario.result === "reconnecting",
			awaitRecovery: async () => {},
			now: () => 100,
			unknownDeadlineMs: 0,
			logger: { info: () => {}, warn: () => {} },
		});
		const expected: typeof emit.mock.calls =
			scenario.result === "recovered"
				? [["stream_restored", {}]]
				: scenario.result === "failed" || scenario.result === "reconnecting"
					? [["stream_restore_failed", { reason: scenario.reason }]]
					: [];
		try {
			expect(emit.mock.calls).toEqual(expected);
			// Handed to the reconnect window, the one-shot failure notice stays
			// away: the window's status and end state say what happens next.
			expect(Boolean(notificationExists("stream_recovery_failed"))).toBe(
				scenario.result === "failed",
			);
		} finally {
			notificationRemove("stream_recovery_failed");
		}
	},
);

test("engine indicator records only loss and recovery edges while streaming", () => {
	reportEngineState({ isStreaming: true, reachable: false });
	reportEngineState({ isStreaming: true, reachable: false });
	reportEngineState({ isStreaming: true, reachable: true });
	reportEngineState({ isStreaming: true, reachable: true });
	expect(emit.mock.calls).toEqual([
		["engine_lost", { streaming: true }],
		["engine_recovered", { streaming: true }],
	]);
});

test("clearing engine loss after Stop and non-engine indicators record no engine recovery", () => {
	reportEngineState({ isStreaming: true, reachable: false });
	emit.mockClear();
	reportEngineState({ isStreaming: false, reachable: true });
	evaluateIndicator("active-source-lost", true, true);
	evaluateIndicator("active-source-lost", true, false);
	expect(emit.mock.calls).toEqual([]);
});

test("idle reconnect records boot loss once and recovery after a completed heal broadcast", async () => {
	const live = spyOn(streaming, "getIsStreaming").mockReturnValue(false);
	const timers: (() => void)[] = [];
	let reachable = false;
	let broadcasts = 0;
	try {
		await initEngineConnection({
			refreshCapabilities: async () => {},
			isEngineReachable: () => reachable,
			reportEngineState: () => {},
			broadcastEngineState: () => {
				if (++broadcasts === 1) throw new Error("broadcast failed");
			},
			logger: { info: () => {}, warn: () => {} },
			setTimer: (fn) => {
				timers.push(fn);
				const timer = setTimeout(() => {}, 1_000_000);
				clearTimeout(timer);
				return timer;
			},
			clearTimer: clearTimeout,
		});
		timers.shift()?.();
		await settleEngineReconnect();
		reachable = true;
		timers.shift()?.();
		await settleEngineReconnect();
		expect(emit.mock.calls).toEqual([["engine_lost", { streaming: false }]]);
		timers.shift()?.();
		await settleEngineReconnect();
		expect(emit.mock.calls).toEqual([
			["engine_lost", { streaming: false }],
			["engine_recovered", { streaming: false }],
		]);
	} finally {
		live.mockRestore();
	}
});

test.each([true, false])(
	"reachable boot while streaming=%s records no engine loss or recovery",
	async (isStreaming) => {
		const live = spyOn(streaming, "getIsStreaming").mockReturnValue(
			isStreaming,
		);
		try {
			await initEngineConnection({
				refreshCapabilities: async () => {},
				isEngineReachable: () => true,
				reportEngineState: () => {},
				logger: { info: () => {}, warn: () => {} },
			});
			expect(emit.mock.calls).toEqual([]);
		} finally {
			live.mockRestore();
		}
	},
);

test("reconnect leaves live engine loss and recovery reporting to the indicator", async () => {
	const live = spyOn(streaming, "getIsStreaming").mockReturnValue(true);
	const timers: (() => void)[] = [];
	let reachable = false;
	try {
		await initEngineConnection({
			refreshCapabilities: async () => {},
			isEngineReachable: () => reachable,
			reportEngineState: () => {},
			broadcastEngineState: () => {},
			logger: { info: () => {}, warn: () => {} },
			setTimer: (fn) => {
				timers.push(fn);
				const timer = setTimeout(() => {}, 1_000_000);
				clearTimeout(timer);
				return timer;
			},
			clearTimer: clearTimeout,
		});
		reachable = true;
		timers.shift()?.();
		await settleEngineReconnect();
		expect(emit.mock.calls).toEqual([]);
	} finally {
		live.mockRestore();
	}
});

test.each(["links", "config"] as const)(
	"autostart %s refusal records a bounded reason without credentials, and its notice stays",
	async (scenario) => {
		const live = spyOn(streaming, "getIsStreaming").mockReturnValue(false);
		const links = spyOn(srtla, "genSrtlaIpList").mockReturnValue(
			scenario === "links" ? [] : ["192.0.2.1"],
		);
		const validate = spyOn(streaming, "validateConfig").mockRejectedValue(
			new Error("secret URL"),
		);
		// With automatic reconnect on, a missing link is waited for instead
		// (autostart-late-link.test.ts); a refused configuration never is.
		if (scenario === "links") getConfig().auto_reconnect = false;
		try {
			await autoStartStream(AUTOSTART_MAX_LINK_ATTEMPTS);
			expect(emit.mock.calls).toEqual([
				[
					"stream_autostart_failed",
					{
						reason:
							scenario === "links"
								? "network_links_unavailable"
								: "start_invalid",
					},
				],
			]);
			// Nobody is at the page when a box boots: the notice waits for them.
			expect(notificationExists("stream_autostart_failed")).toMatchObject({
				type: "error",
				isPersistent: true,
				isDismissable: true,
				key:
					scenario === "links"
						? "notifications.streamAutostartNoLinksFailed"
						: "notifications.streamAutostartFailed",
				params:
					scenario === "links"
						? {
								attempt: AUTOSTART_MAX_LINK_ATTEMPTS,
								maxAttempts: AUTOSTART_MAX_LINK_ATTEMPTS,
								class: "network_links_unavailable",
								retryState: "exhausted",
							}
						: {
								phase: "params",
								class: "start_invalid",
								retryState: "not_retriable",
							},
			});
		} finally {
			notificationRemove("stream_autostart_failed");
			delete getConfig().auto_reconnect;
			live.mockRestore();
			links.mockRestore();
			validate.mockRestore();
		}
	},
);

test.each([
	["idle", true],
	["reconciling", true],
	["stopping", true],
	["stop_failed", true],
	["starting", false],
	["streaming", false],
	["reconfiguring", false],
] as const)(
	"autostart refused as busy with the session %s records it: %p",
	async (state, recorded) => {
		const spies = [
			spyOn(streaming, "getIsStreaming").mockReturnValue(false),
			spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
			spyOn(streaming, "validateConfig").mockResolvedValue({} as never),
			spyOn(orchestrator, "startStreamSession").mockResolvedValue({
				result: "busy",
				attemptId: "event-attempt",
			}),
			spyOn(orchestrator, "getStreamSessionSnapshot").mockReturnValue({
				state,
				generation: 0,
			}),
		];
		try {
			await autoStartStream(1, () => true);
			expect(emit.mock.calls).toEqual(
				recorded
					? [["stream_autostart_failed", { reason: "session_busy" }]]
					: [],
			);
			expect(notificationExists("stream_autostart_failed") !== undefined).toBe(
				recorded,
			);
		} finally {
			notificationRemove("stream_autostart_failed");
			for (const spy of spies) spy.mockRestore();
		}
	},
);

test("autostart refused as busy while a stream runs records nothing", async () => {
	const spies = [
		// Not streaming when the Start at boot looks, on air when it is refused.
		spyOn(streaming, "getIsStreaming")
			.mockReturnValueOnce(false)
			.mockReturnValue(true),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(streaming, "validateConfig").mockResolvedValue({} as never),
		spyOn(orchestrator, "startStreamSession").mockResolvedValue({
			result: "busy",
			attemptId: "event-attempt",
		}),
		spyOn(orchestrator, "getStreamSessionSnapshot").mockReturnValue({
			state: "idle",
			generation: 0,
		}),
	];
	try {
		await autoStartStream(1, () => true);
		expect(emit.mock.calls).toEqual([]);
		expect(notificationExists("stream_autostart_failed")).toBeUndefined();
	} finally {
		notificationRemove("stream_autostart_failed");
		for (const spy of spies) spy.mockRestore();
	}
});

test("autostart whose start failed records the failure's class and leaves the notice", async () => {
	const failed = {
		result: "failed",
		attemptId: "event-attempt",
		failure: {
			attemptId: "event-attempt",
			phase: "start-rpc",
			class: "receiver_unreachable",
			retriable: false,
		},
	} as const;
	const spies = [
		spyOn(streaming, "getIsStreaming").mockReturnValue(false),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(streaming, "validateConfig").mockResolvedValue({} as never),
		spyOn(orchestrator, "startStreamSession").mockResolvedValue(failed),
	];
	// With automatic reconnect on, this Start is tried again first
	// (autostart-late-link.test.ts).
	getConfig().auto_reconnect = false;
	try {
		await autoStartStream(1, () => true);
		// The session is asked to keep its own start notice to itself.
		expect(
			spies[3]?.mock.calls.map(([request]) => [
				request.origin,
				request.quietTerminalFailure,
			]),
		).toEqual([["autostart", true]]);
		expect(emit.mock.calls).toEqual([
			["stream_autostart_failed", { reason: "receiver_unreachable" }],
		]);
		expect(notificationExists("stream_autostart_failed")).toMatchObject({
			type: "error",
			isPersistent: true,
			isDismissable: true,
			key: "notifications.streamAutostartFailed",
			params: {
				phase: "start-rpc",
				class: "receiver_unreachable",
				retryState: "not_retriable",
			},
		});
	} finally {
		notificationRemove("stream_autostart_failed");
		delete getConfig().auto_reconnect;
		for (const spy of spies) spy.mockRestore();
	}
});

// The ending is known after the camera check, which reads the journal. A
// Start from the page or a remote controller can bring the stream up while it
// reads: nothing streams when the Start at boot fails, a stream runs when the
// check comes back without a wait.
test("autostart whose start failed records it and leaves no notice when a stream came up during the camera check", async () => {
	let live = false;
	const spies = [
		spyOn(streaming, "getIsStreaming").mockImplementation(() => live),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(streaming, "validateConfig").mockResolvedValue({} as never),
		spyOn(orchestrator, "startStreamSession").mockResolvedValue({
			result: "failed",
			attemptId: "event-attempt",
			failure: {
				attemptId: "event-attempt",
				phase: "start-rpc",
				class: "engine_internal",
				retriable: false,
			},
		}),
	];
	// What the device log still held of the failed start is stored before the
	// check: the other Start's own events would take its place.
	const storedAhead = spyOn(events, "storeEventsBefore").mockImplementation(
		() => {},
	);
	const check = spyOn(
		reconnectWiring,
		"reconnectAfterStartWithoutInput",
	).mockImplementation(async () => {
		expect(live).toBe(false);
		expect(storedAhead.mock.calls).toEqual([
			["stream_autostart_failed", { reason: "engine_internal" }],
		]);
		await Promise.resolve();
		live = true;
		return undefined;
	});
	// The window reads the running stream too, and does not open.
	reconnectWiring.resetStreamReconnectForTest();
	try {
		await autoStartStream(1, () => true);
		expect(check).toHaveBeenCalledTimes(1);
		expect(storedAhead).toHaveBeenCalledTimes(1);
		expect(emit.mock.calls).toEqual([
			["stream_autostart_failed", { reason: "engine_internal" }],
		]);
		expect(notificationExists("stream_autostart_failed")).toBeUndefined();
	} finally {
		notificationRemove("stream_autostart_failed");
		check.mockRestore();
		storedAhead.mockRestore();
		for (const spy of spies) spy.mockRestore();
		reconnectWiring.resetStreamReconnectForTest();
	}
});

// The session takes the notice away in the turn the stream commits. Taken away
// later, it would take the notice of an ending that came after that stream.
test("a commit to streaming takes the notice at once, and never one raised after it", async () => {
	const status = spyOn(streaming, "updateStatus").mockReturnValue(true);
	const raise = (text: string) =>
		notificationBroadcast(
			"stream_autostart_failed",
			"error",
			text,
			0,
			true,
			true,
		);
	try {
		raise("An earlier ending.");
		streamSessionProductionDeps.setStreamingStatus(true);
		expect(notificationExists("stream_autostart_failed")).toBeUndefined();

		// That stream ended, and the next ending is told right after.
		raise("A later ending.");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(notificationExists("stream_autostart_failed")).toMatchObject({
			msg: "A later ending.",
		});
	} finally {
		notificationRemove("stream_autostart_failed");
		status.mockRestore();
	}
});

test.each([
	[
		"one the page has a sentence for",
		"srt_encryption_unavailable",
		"srt_encryption_unavailable",
	],
	["a number of the engine's", -32002, undefined],
	["a text of the failing step", "rtmp://203.0.113.5/live/key", undefined],
	["absent", undefined, undefined],
] as const)(
	"autostart whose start failed sends the failure's code only when it is %s",
	async (_case, code, sent) => {
		const spies = [
			spyOn(streaming, "getIsStreaming").mockReturnValue(false),
			spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
			spyOn(streaming, "validateConfig").mockResolvedValue({} as never),
			spyOn(orchestrator, "startStreamSession").mockResolvedValue({
				result: "failed",
				attemptId: "event-attempt",
				failure: {
					attemptId: "event-attempt",
					phase: "start-rpc",
					class: "start_invalid",
					retriable: false,
					...(code === undefined ? {} : { code }),
				},
			}),
		];
		try {
			await autoStartStream(1, () => true);
			expect(notificationExists("stream_autostart_failed")?.params).toEqual({
				phase: "start-rpc",
				class: "start_invalid",
				...(sent === undefined ? {} : { code: sent }),
				retryState: "not_retriable",
			});
		} finally {
			notificationRemove("stream_autostart_failed");
			for (const spy of spies) spy.mockRestore();
		}
	},
);

/** The notice a Start at boot left, and one of another kind beside it. */
function standingNotices() {
	notificationBroadcast(
		"stream_autostart_failed",
		"error",
		"Automatic stream start failed.",
		0,
		true,
	);
	notificationBroadcast("events_test_other", "error", "Other.", 0, true);
	return () => {
		notificationRemove("stream_autostart_failed");
		notificationRemove("events_test_other");
	};
}

/** The commit hook's work is begun and not waited for: give it its turns. */
async function settled(done: () => boolean): Promise<boolean> {
	for (let turn = 0; turn < 200 && !done(); turn++)
		await new Promise<void>((resolve) => setImmediate(resolve));
	return done();
}

test.each(STREAM_LAUNCH_ORIGINS)(
	"a stream started by %s takes the notice of a failed automatic start away",
	async (origin) => {
		const owed = spyOn(srtla, "reloadOwedAtLaunchCommit").mockResolvedValue(
			false as never,
		);
		const status = spyOn(streaming, "updateStatus").mockReturnValue(true);
		const clear = standingNotices();
		try {
			const h = session({
				setStreamingStatus: streamSessionProductionDeps.setStreamingStatus,
			});
			expect(await h.start({ origin, launch: async () => {} })).toMatchObject({
				result: "started",
			});
			expect(status.mock.calls).toEqual([[true]]);

			expect(
				await settled(
					() => notificationExists("stream_autostart_failed") === undefined,
				),
			).toBe(true);
			// Only that notice: the stream says nothing about any other.
			expect(notificationExists("events_test_other")).toBeDefined();
		} finally {
			clear();
			status.mockRestore();
			owed.mockRestore();
		}
	},
);

// The Start at boot was refused while the engine was still being read, and
// the read then found the stream running: no Start commits, the box is live.
test("a stream a read of the engine adopted takes the notice of a failed automatic start away", async () => {
	const status = spyOn(streaming, "updateStatus").mockReturnValue(true);
	const clear = standingNotices();
	try {
		const h = session({
			setStreamingStatus: streamSessionProductionDeps.setStreamingStatus,
			queryRuntime: async () => "streaming",
		});
		expect(await h.reconcile()).toBe("streaming");
		expect(status.mock.calls).toEqual([[true]]);

		expect(
			await settled(
				() => notificationExists("stream_autostart_failed") === undefined,
			),
		).toBe(true);
		expect(notificationExists("events_test_other")).toBeDefined();
	} finally {
		clear();
		status.mockRestore();
	}
});

test("a read of the engine that finds no stream leaves the notice of a failed automatic start standing", async () => {
	const status = spyOn(streaming, "updateStatus").mockReturnValue(true);
	const clear = standingNotices();
	try {
		const h = session({
			setStreamingStatus: streamSessionProductionDeps.setStreamingStatus,
			queryRuntime: async () => "idle",
		});
		expect(await h.reconcile()).toBe("idle");

		await settled(() => false);
		expect(notificationExists("stream_autostart_failed")).toBeDefined();
	} finally {
		clear();
		status.mockRestore();
	}
});

test("a start that fails leaves the notice of a failed automatic start standing", async () => {
	const owed = spyOn(srtla, "reloadOwedAtLaunchCommit").mockResolvedValue(
		false as never,
	);
	const status = spyOn(streaming, "updateStatus").mockReturnValue(true);
	const clear = standingNotices();
	try {
		const h = session({
			setStreamingStatus: streamSessionProductionDeps.setStreamingStatus,
			reportTerminalFailure: () => {},
		});
		expect(
			await h.start({
				origin: "ui",
				launch: async () => {
					throw new Error("the start failed");
				},
			}),
		).toMatchObject({ result: "failed" });

		await settled(() => false);
		expect(notificationExists("stream_autostart_failed")).toBeDefined();
	} finally {
		clear();
		status.mockRestore();
		owed.mockRestore();
	}
});

test("a later ending of a Start at boot replaces the notice of an earlier one, and a dismissal ends it", async () => {
	const refused = spyOn(orchestrator, "startStreamSession").mockResolvedValue({
		result: "busy",
		attemptId: "event-attempt",
	});
	const spies = [
		refused,
		spyOn(streaming, "getIsStreaming").mockReturnValue(false),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(streaming, "validateConfig").mockResolvedValue({} as never),
		spyOn(orchestrator, "getStreamSessionSnapshot").mockReturnValue({
			state: "reconciling",
			generation: 0,
		}),
	];
	const standing = () =>
		getPersistentNotifications(true)
			.show.filter(({ name }) => name === "stream_autostart_failed")
			.map(({ key, is_dismissable }) => ({ key, is_dismissable }));
	getConfig().auto_reconnect = false;
	try {
		await autoStartStream(1, () => true);
		expect(standing()).toEqual([
			{
				key: "notifications.streamAutostartBusyFailed",
				is_dismissable: true,
			},
		]);

		refused.mockResolvedValue({
			result: "failed",
			attemptId: "event-attempt",
			failure: {
				attemptId: "event-attempt",
				phase: "start-rpc",
				class: "start_timeout",
				retriable: true,
			},
		});
		await autoStartStream(1, () => true);
		// One at a time, the newest.
		expect(standing()).toEqual([
			{ key: "notifications.streamAutostartFailed", is_dismissable: true },
		]);

		notificationDismiss("stream_autostart_failed");
		expect(standing()).toEqual([]);
	} finally {
		notificationRemove("stream_autostart_failed");
		delete getConfig().auto_reconnect;
		for (const spy of spies) spy.mockRestore();
	}
});
