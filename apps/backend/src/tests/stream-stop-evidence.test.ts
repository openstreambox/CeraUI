import { expect, onTestFinished, spyOn, test } from "bun:test";
import { connect } from "@ceralive/cerastream";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import * as engineRuntime from "../modules/streaming/engine-runtime-state.ts";
import { recentRelaySession } from "../modules/streaming/recent-relay-session.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import type { StreamingBackend } from "../modules/streaming/streaming-backend.ts";
import * as registry from "../modules/streaming/streaming-engine.ts";
import { stopGeneration } from "../modules/streaming/streamloop/session.ts";
import { confirmUnownedEngineStop } from "../modules/streaming/streamloop/stop-evidence.ts";
import { authorityEnginePeer } from "./helpers/authority-engine-peer.ts";

test.each(["idle", "unknown", "streaming"] as const)(
	"unowned engine Stop requires positive evidence: %s",
	async (runtime) => {
		// Given a real factory whose stop adapter has no locally owned client.
		let marked = false;
		let stops = 0;
		const session = createStreamSessionOrchestrator({
			initialLiveness: "unknown",
			createAttemptId: () => "unowned",
			setStreamingStatus: () => {},
			queryRuntime: async () => "unknown",
			markStreamingForOta: () => {
				marked = true;
			},
			unmarkStreamingForOta: () => {
				marked = false;
			},
			stopRuntime: () =>
				new Promise<void>((resolve, reject) => {
					confirmUnownedEngineStop(
						async (outcome) => {
							if (outcome.ok) resolve();
							else reject(outcome.error);
						},
						{
							query: async () => runtime,
							stop: (onStopped) => {
								stops++;
								onStopped?.();
								return true;
							},
						},
					);
				}),
		});
		await session.reconcile();
		// When Stop must distinguish client absence from actual engine idle.
		const result = await session.stop("operator");
		// Then unknown retains protection, while live evidence requires an actual stop.
		expect(result.result).toBe(
			runtime === "unknown" ? "stop_failed" : "stopped",
		);
		expect(marked).toBe(runtime === "unknown");
		expect(stops).toBe(runtime === "streaming" ? 1 : 0);
	},
);

test("a person's press during the unowned-engine probe makes that probe's Stop theirs", async () => {
	// An old engine (no instance id) that this backend never owned.
	const engine = await authorityEnginePeer({
		authority: false,
		instance: undefined,
	});
	const backend = new CerastreamBackend({
		connect: (options) => connect({ ...options, socketPath: engine.path }),
	});
	const probe =
		Promise.withResolvers<
			Awaited<ReturnType<typeof engineRuntime.queryEngineRuntimeStreaming>>
		>();
	const selector = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const query = spyOn(
		engineRuntime,
		"queryEngineRuntimeStreaming",
	).mockReturnValue(probe.promise);
	onTestFinished(() => {
		selector.mockRestore();
		query.mockRestore();
	});
	const session = createStreamSessionOrchestrator({
		initialLiveness: "unknown",
		createAttemptId: () => "unowned",
		setStreamingStatus: () => {},
		queryRuntime: async () => "unknown",
		stopRuntime: stopGeneration,
	});
	await session.reconcile();
	// A machine Stop probes the engine; a person presses before the probe answers.
	const machine = session.stop("reconfigure");
	const press = session.stop("operator");
	probe.resolve("unknown");
	expect(await Promise.all([machine, press])).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
	]);
	expect(engine.stops()).toEqual([{}]);
});

// A Stop that finds no engine session of its own confirms the stop through the
// fallback route. An engine-confirmed Stop stamps the relay session's end, as
// the owned route's engine-stopped callback does, and does so exactly once.
test.each([
	["unknown", "unowned legacy confirmStop stamps once"],
	["streaming", "unowned legacy Stop of a streaming engine stamps once"],
] as const)("%s: %s", async (runtime) => {
	let stops = 0;
	const backend = {
		stop: (onStopped: () => void) => {
			stops++;
			// The first call is the owned route, which finds no session.
			if (stops === 1) return false;
			onStopped();
			return true;
		},
		confirmStop: async () => {},
		settleStop: () => undefined,
		verifyLegacyStopAdmission: async () => "confirmed" as const,
	} as unknown as StreamingBackend;
	const selector = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const query = spyOn(
		engineRuntime,
		"queryEngineRuntimeStreaming",
	).mockResolvedValue(runtime);
	const stamped = spyOn(recentRelaySession, "stopped");
	onTestFinished(() => {
		selector.mockRestore();
		query.mockRestore();
		stamped.mockRestore();
	});

	await stopGeneration(1, true);

	expect(stamped).toHaveBeenCalledTimes(1);
	expect(stops).toBe(runtime === "streaming" ? 2 : 1);
});

test("an unowned Stop that finds the engine already idle stamps nothing", async () => {
	const backend = {
		stop: () => false,
		settleStop: () => undefined,
		verifyLegacyStopAdmission: async () => "confirmed" as const,
	} as unknown as StreamingBackend;
	const selector = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const query = spyOn(
		engineRuntime,
		"queryEngineRuntimeStreaming",
	).mockResolvedValue("idle");
	const stamped = spyOn(recentRelaySession, "stopped");
	onTestFinished(() => {
		selector.mockRestore();
		query.mockRestore();
		stamped.mockRestore();
	});

	await stopGeneration(1, true);

	expect(stamped).not.toHaveBeenCalled();
});
