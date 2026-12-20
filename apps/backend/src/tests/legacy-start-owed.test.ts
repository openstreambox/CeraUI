/*
  A legacy Start whose answer the box no longer has.

  A legacy engine (no lifecycle authority) can answer a Stop or a runtime query
  "idle" and still open the session of a Start it was sent earlier. While that
  Start's answer is owed, no idle from the engine that took it settles the box:
  not after the launch is retired, not after a Stop, not on the reconnect path.
  Only the Start's own answer, the engine reporting a session, or a different
  engine process ends the debt. A process is different only when both name
  themselves and the names differ; how old one looks beside the stream's marker
  proves nothing, since a clock can step and a touch can fail.
*/

import { describe, expect, test } from "bun:test";
import {
	CerastreamConnectionError,
	CerastreamRpcError,
	CerastreamTimeoutError,
	STATUS_SNAPSHOT_FEATURE,
} from "@ceraui/cerastream";
import type { StopFacts } from "../modules/streaming/authority-stop.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { currentRuntimeObservationSilence } from "../modules/streaming/engine-runtime-observation.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import type { EngineRuntimeState } from "../modules/streaming/streaming-backend.ts";
import { confirmUnownedEngineStop } from "../modules/streaming/streamloop/stop-evidence.ts";

const config = {
	max_br: 8000,
	srt_latency: 2000,
	balancer: "adaptive",
	pipeline: "test",
};
const target = {
	pipeline: "test",
	host: "127.0.0.1",
	port: 9000,
	streamid: "test",
};

const dropped = () =>
	new CerastreamConnectionError("control connection lost", undefined, "lost");
const timedOut = () => new CerastreamTimeoutError("start", 10_000);
const refused = () =>
	new CerastreamRpcError(-32000, "start refused", undefined, 1);
/** The in-repo client's guard before the write: no Start byte left the box. */
const notWritten = () =>
	new CerastreamConnectionError(
		"control connection is not open",
		undefined,
		"closed",
	);

/**
 * A legacy engine behind the real backend and orchestrator. Its first Start is
 * dispatched and answered only by `failStart`; the first `stopDrops` Stops
 * lose their connection; the runtime query reads `observed`. `restart` gives
 * it a new process, with that id on every later hello.
 */
const legacyEngine = (
	instance: string | undefined,
	options: {
		readonly stopDrops?: number;
		readonly authority?: boolean;
		readonly stopDeadlineMs?: number;
	} = {},
) => {
	let current = instance;
	let helloGate:
		| { readonly gate: Promise<void>; readonly from: string | undefined }
		| undefined;
	let eventGate:
		| { readonly gate: Promise<void>; readonly subscribed: () => void }
		| undefined;
	let youngerThanMarker = false;
	let streaming = false;
	let marked = false;
	let stops = 0;
	let observed: EngineRuntimeState = "idle";
	// A raw status frame that overrides `observed` on the next snapshot.
	let frame: { state: string; streaming: boolean } | undefined;
	let facts: StopFacts | undefined;
	let silent = false;
	let expire: (() => void) | undefined;
	let firstStart = true;
	const dispatched = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<{
		session_id: string;
		state: "streaming";
	}>();
	const backend = new CerastreamBackend({
		getConfig: () => config,
		touchStreamMarker: () => {},
		onEngineUnreachable: () => {},
		connect: async () => {
			const delayed = helloGate;
			helloGate = undefined;
			const id = delayed === undefined ? current : delayed.from;
			await delayed?.gate;
			return {
				hello: {
					schema_version: options.authority ? "0.25.0" : "0.1.0",
					...(id !== undefined && { instance_id: id }),
				},
				getCapabilities: async () => ({
					features: options.authority
						? [
								"attempt-scoped-start",
								"lifecycle-authority",
								STATUS_SNAPSHOT_FEATURE,
							]
						: id !== undefined
							? [STATUS_SNAPSHOT_FEATURE]
							: [],
				}),
				prepareStart: async () => ({ attempt_id: "att-1" }),
				listSwitchTargets: async () => ({ switch_targets: [] }),
				subscribeEvents: async (
					params: { snapshot?: boolean },
					onEvent: (event: unknown) => void,
				) => {
					const held = eventGate;
					eventGate = undefined;
					if (held !== undefined) {
						held.subscribed();
						await held.gate;
						onEvent({
							type: "status",
							state: "streaming",
							streaming: true,
							seq: 1,
						});
					} else if (params.snapshot)
						onEvent({
							type: "status",
							state: observed === "streaming" ? "streaming" : "idle",
							streaming: observed === "streaming",
							...frame,
							seq: 1,
							snapshot: true,
						});
					return { close() {} };
				},
				start: async () => {
					if (!firstStart) return { session_id: "s2", state: "streaming" };
					firstStart = false;
					dispatched.resolve();
					return answer.promise;
				},
				stop: async () => {
					if (++stops <= (options.stopDrops ?? 0)) throw dropped();
					// A Stop ends whatever session the engine has.
					observed = "idle";
					return { state: "idle" };
				},
				close: async () => {},
			};
		},
	} as never);
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		setStreamingStatus: (value) => {
			streaming = value;
		},
		getStreamingStatus: () => streaming,
		queryRuntime: async () => {
			if (observed === "unknown" && silent)
				currentRuntimeObservationSilence()("empty_snapshot");
			return observed;
		},
		silenceSettlesUnconfirmed: async () => youngerThanMarker,
		markStreamingForOta: () => {
			marked = true;
		},
		unmarkStreamingForOta: () => {
			marked = false;
		},
		latestEngineInstance: () => backend.latestEngineInstance(),
		engineSessionsSeen: () => backend.engineSessionsSeen(),
		streamAuthority: () => backend.authorityPeer(),
		...(options.stopDeadlineMs !== undefined && {
			stopDeadlineMs: options.stopDeadlineMs,
		}),
		retryPolicy: {
			maxAttempts: 1,
			attemptTimeoutMs: 10_000,
			totalBudgetMs: 10_000,
			baseDelayMs: 1,
			maxDelayMs: 1,
		},
		scheduleLaunchDeadline: (callback) => {
			expire ??= callback;
			return 0;
		},
		cancelLaunchDeadline: () => {},
		stopRuntime: async (_generation, confirmUnknown, request) => {
			if (request?.recoverAdmission)
				return backend.settleStop(request, async () => {});
			facts = request?.facts;
			return new Promise<void>((resolve, reject) => {
				const finish = async (
					outcome: { ok: true } | { ok: false; error: unknown },
				) => {
					if (facts !== undefined) facts.swept = true;
					if (outcome.ok) resolve();
					else reject(outcome.error);
				};
				if (
					!backend.stop(
						() => finish({ ok: true }),
						(error) => finish({ ok: false, error }),
						undefined,
						facts,
					)
				)
					confirmUnownedEngineStop(
						finish,
						{
							// As in production, a session the query finds is adopted.
							query: async () =>
								observed === "streaming"
									? backend.reconcileRuntimeState()
									: observed,
							stop: backend.stop.bind(backend),
							confirmStop: backend.confirmStop.bind(backend),
						},
						() => confirmUnknown,
						request ?? {},
					);
			});
		},
	});
	const starting = () =>
		session.start({
			origin: "ui",
			launch: ({ attemptId }) =>
				backend.start(
					config as never,
					target,
					createLaunchTransaction(attemptId),
				),
		});
	return {
		session,
		backend,
		starting,
		dispatched: dispatched.promise,
		failStart: (error: unknown) => answer.reject(error),
		/** The Start's own answer: its session opened. */
		openStart: () => answer.resolve({ session_id: "s1", state: "streaming" }),
		expire: () => expire?.(),
		/** A new engine process; the box reads its hello on the next connect. */
		restart: async (next: string | undefined) => {
			current = next;
			await backend.reconcileRuntimeState().catch(() => {});
		},
		/** A probe whose hello, from the engine it reached, arrives late. */
		delayedHello: (from = current) => {
			const gate = Promise.withResolvers<void>();
			helloGate = { gate: gate.promise, from };
			const probe = backend.probeEngine();
			return async () => {
				gate.resolve();
				await probe;
			};
		},
		/**
		 * A read that gets its engine's frame, a session, only when released:
		 * the connection is made now, whatever engine runs by then.
		 */
		delayedSighting: async () => {
			const gate = Promise.withResolvers<void>();
			const subscribed = Promise.withResolvers<void>();
			eventGate = { gate: gate.promise, subscribed: subscribed.resolve };
			const read = backend.reconcileRuntimeState();
			await subscribed.promise;
			return async () => {
				gate.resolve();
				await read;
			};
		},
		/**
		 * The engine process reads as younger than the stream's marker: a real
		 * restart, a clock that stepped back or a marker touch that failed.
		 */
		looksYounger: (says: "idle" | "nothing") => {
			youngerThanMarker = true;
			silent = says === "nothing";
			observed = silent ? "unknown" : "idle";
		},
		observe: (state: EngineRuntimeState) => {
			observed = state;
		},
		/** The engine's next status snapshot says exactly this. */
		frame: (next: { state: string; streaming: boolean } | undefined) => {
			frame = next;
		},
		stops: () => stops,
		/** Whether the updater still finds the stream's marker. */
		marked: () => marked,
	};
};

type Engine = ReturnType<typeof legacyEngine>;

const startAgain = (engine: Engine) =>
	engine.session.start({ origin: "ui", launch: async () => {} });

/** How the Start's answer goes missing after it was dispatched. */
const VARIANTS = {
	"dropped after the write": async (engine: Engine) => {
		engine.failStart(dropped());
	},
	"timed out": async (engine: Engine) => {
		engine.failStart(timedOut());
	},
	"cut by the launch deadline": async (engine: Engine) => {
		// The launch is retired while the request is still out; the client's
		// own timeout ends it later.
		engine.expire();
		await Bun.sleep(10);
		engine.failStart(timedOut());
	},
} as const;
type Variant = keyof typeof VARIANTS;

/** The paths on which base forgot the owed answer. */
const PATHS = {
	/** The launch fails on its own; its rollback Stop loses its socket too. */
	"automatic rollback": async (engine: Engine, variant: Variant) => {
		const first = engine.starting();
		await engine.dispatched;
		await VARIANTS[variant](engine);
		expect((await first).result).toBe("failed");
	},
	/** An operator presses Stop while the Start is out. */
	"operator Stop during dispatch": async (engine: Engine, variant: Variant) => {
		const first = engine.starting();
		await engine.dispatched;
		const stopping = engine.session.stop("operator");
		await Bun.sleep(2);
		await VARIANTS[variant](engine);
		expect((await stopping).result).toBe("stop_failed");
		await first;
	},
} as const;
type Path = keyof typeof PATHS;

const pathOptions = (path: Path) =>
	path === "automatic rollback" ? { stopDrops: 1 } : {};

/** Every way the box could take the engine's idle for a release. */
const expectHeld = async (engine: Engine) => {
	expect(await engine.session.reconcile()).not.toBe("idle");
	await engine.session.reconcileLostSession(() => true);
	expect(engine.session.snapshot().state).not.toBe("idle");
	expect(engine.session.streamLiveness()).toBe("unknown");
	expect(engine.marked()).toBe(true);
	expect((await startAgain(engine)).result).toBe("busy");
	expect(await engine.session.stop("operator")).toMatchObject({
		result: "stop_failed",
	});
	expect(engine.session.snapshot().state).not.toBe("idle");
	expect(engine.marked()).toBe(true);
	expect((await startAgain(engine)).result).toBe("busy");
};

describe("a legacy Start whose answer is lost", () => {
	for (const path of Object.keys(PATHS) as Path[])
		for (const variant of Object.keys(VARIANTS) as Variant[])
			for (const instance of ["engine-1", undefined])
				test(`${path}, ${variant}: the same engine's idle never settles it (${instance ?? "unnamed"})`, async () => {
					const engine = legacyEngine(instance, pathOptions(path));
					await PATHS[path](engine, variant);
					await Bun.sleep(10);
					await expectHeld(engine);
				});

	test("a Stop that cut the Start and lost its own socket leaves it owed", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		const first = engine.starting();
		await engine.dispatched;
		const stopping = engine.session.stop("operator");
		engine.failStart(dropped());
		expect((await stopping).result).toBe("stop_failed");
		await first;
		await expectHeld(engine);
	});
});

describe("who answered last decides", () => {
	/** `[Start peer, hellos after it]`, and whether the debt ends. */
	const CASES = [
		["engine-1", ["engine-1"], false],
		[undefined, [undefined], false],
		["engine-1", [undefined], false],
		// Nothing names the engine the Start went to, so nothing differs from it.
		[undefined, ["engine-2"], false],
		["engine-1", ["engine-2"], true],
		// An unnamed Stop peer does not block a named replacement after it.
		["engine-1", [undefined, "engine-2"], true],
	] as const;
	for (const [start, hellos, clears] of CASES)
		test(`Start on ${start ?? "unnamed"}, then ${hellos.map((h) => h ?? "unnamed").join(" then ")}: ${clears ? "released" : "still owed"}`, async () => {
			const engine = legacyEngine(start, { stopDrops: 1 });
			await PATHS["operator Stop during dispatch"](
				engine,
				"dropped after the write",
			);
			for (const hello of hellos) {
				await engine.restart(hello);
				// Each reconnect reads the engine's hello.
				await engine.session.reconcileLostSession(() => true);
				await engine.session.reconcile();
			}
			if (!clears) {
				await expectHeld(engine);
				return;
			}
			expect(await engine.session.stop("operator")).toEqual({
				result: "stopped",
			});
			expect(engine.session.snapshot().state).toBe("idle");
			expect((await startAgain(engine)).result).toBe("started");
		});

	test("a replacement after the automatic rollback releases the held reconcile", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		await PATHS["automatic rollback"](engine, "dropped after the write");
		expect(await engine.session.reconcile()).not.toBe("idle");
		await engine.restart("engine-2");
		await engine.session.reconcileLostSession(() => true);
		await engine.session.reconcile();
		expect(engine.session.snapshot().state).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});
});

describe("an answered Start owes nothing", () => {
	for (const [how, error] of [
		["refused by the engine", refused],
		["proved never written", notWritten],
	] as const)
		test(`${how}: the engine's idle settles as before`, async () => {
			const engine = legacyEngine(undefined);
			const first = engine.starting();
			await engine.dispatched;
			engine.failStart(error());
			expect((await first).result).toBe("failed");
			await engine.session.reconcile();
			expect(engine.session.snapshot().state).toBe("idle");
			expect((await startAgain(engine)).result).toBe("started");
		});

	test("an operator Stop that waited for a refused Start answers stopped", async () => {
		const engine = legacyEngine("engine-1");
		const first = engine.starting();
		await engine.dispatched;
		const stopping = engine.session.stop("operator");
		await Bun.sleep(2);
		engine.failStart(refused());
		expect(await stopping).toEqual({ result: "stopped" });
		await first;
		expect(engine.session.snapshot().state).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});

	for (const path of Object.keys(PATHS) as Path[])
		test(`${path}: a session the engine reports settles the debt and is protected`, async () => {
			const engine = legacyEngine(undefined, pathOptions(path));
			await PATHS[path](engine, "timed out");
			expect(await engine.session.reconcile()).not.toBe("idle");
			// The owed Start opened after all.
			engine.observe("streaming");
			expect(await engine.session.reconcile()).not.toBe("idle");
			expect(engine.session.streamLiveness()).toBe("streaming");
			// Now an explicit Stop ends it, and its idle is a real one.
			engine.observe("idle");
			expect(await engine.session.stop("operator")).toEqual({
				result: "stopped",
			});
			expect(engine.session.snapshot().state).toBe("idle");
			expect((await startAgain(engine)).result).toBe("started");
		});
});

describe("a late session of a lost Start", () => {
	for (const path of Object.keys(PATHS) as Path[]) {
		test(`${path}: an operator Stop reaches the live session`, async () => {
			const engine = legacyEngine("engine-1", pathOptions(path));
			await PATHS[path](engine, "timed out");
			expect(await engine.session.reconcile()).not.toBe("idle");
			// The owed Start opened after all; the box is told before the press.
			engine.observe("streaming");
			await engine.session.reconcileLostSession(() => true);
			await engine.session.reconcile();
			expect(engine.session.streamLiveness()).toBe("streaming");
			const before = engine.stops();
			expect(await engine.session.stop("operator")).toEqual({
				result: "stopped",
			});
			expect(engine.stops()).toBeGreaterThan(before);
			expect(engine.session.snapshot().state).toBe("idle");
			expect((await startAgain(engine)).result).toBe("started");
		});

		test(`${path}: a Stop that found and ended the session does not hold admission`, async () => {
			const engine = legacyEngine("engine-1", pathOptions(path));
			await PATHS[path](engine, "timed out");
			expect(await engine.session.reconcile()).not.toBe("idle");
			// The session opens just before the press; only the Stop sees it.
			engine.observe("streaming");
			await engine.session.stop("operator");
			expect(engine.session.streamLiveness()).not.toBe("streaming");
			await engine.session.reconcileLostSession(() => true);
			await engine.session.reconcile();
			expect(engine.session.snapshot().state).toBe("idle");
			expect((await startAgain(engine)).result).toBe("started");
		});
	}

	test("a held Stop whose release check finds the late session hands it to a fresh Stop", async () => {
		// The Stop's unowned query reads unknown and its fallback Stop is lost.
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		engine.observe("unknown");
		await PATHS["operator Stop during dispatch"](engine, "timed out");
		engine.observe("streaming");
		await engine.session.reconcileLostSession(() => true);
		await engine.session.reconcile();
		await engine.session.reconcile();
		const before = engine.stops();
		expect(await engine.session.stop("operator")).toEqual({
			result: "stopped",
		});
		expect(engine.stops()).toBeGreaterThan(before);
		expect(engine.session.snapshot().state).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});

	test("a replacement seen by the periodic check alone releases admission", async () => {
		const engine = legacyEngine("engine-1");
		await PATHS["operator Stop during dispatch"](
			engine,
			"dropped after the write",
		);
		await engine.restart("engine-2");
		// Only the monitor's own read; no reconcile is forced.
		await engine.session.reconcileLostSession(() => true);
		await Bun.sleep(5);
		expect((await startAgain(engine)).result).toBe("started");
	});

	test("a replacement only the backend met releases the box at the next press", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		await PATHS["automatic rollback"](engine, "dropped after the write");
		expect(await engine.session.reconcile()).toBe("reconciling");
		// A new engine process says hello on a connection of the backend's own;
		// nothing reads the engine for the orchestrator.
		await engine.restart("engine-2");
		// That press finds the box still held, and has it read the engine.
		expect((await startAgain(engine)).result).toBe("busy");
		await Bun.sleep(5);
		expect(engine.session.snapshot().state).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});

	test("a late hello from the engine before is no replacement", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		const arrives = engine.delayedHello();
		await engine.restart("engine-2");
		await PATHS["automatic rollback"](engine, "dropped after the write");
		await arrives();
		// engine-2 still owes the Start, whatever the one before it answers.
		await expectHeld(engine);

		await engine.restart("engine-3");
		await engine.session.reconcileLostSession(() => true);
		await Bun.sleep(5);
		expect((await startAgain(engine)).result).toBe("started");
	});

	test("hellos out of order name no engine until the next connection", async () => {
		const { backend, ...engine } = legacyEngine("engine-1");
		const same = engine.delayedHello();
		await engine.restart("engine-1");
		await same();
		expect(backend.latestEngineInstance()).toBe("engine-1");
		const other = engine.delayedHello();
		await engine.restart("engine-2");
		await other();
		expect(backend.latestEngineInstance()).toBeUndefined();
		await engine.restart("engine-2");
		expect(backend.latestEngineInstance()).toBe("engine-2");
	});

	test("a later dial that reached the engine before names no replacement", async () => {
		const { backend, ...engine } = legacyEngine("engine-2");
		const successor = engine.delayedHello("engine-2");
		const before = engine.delayedHello("engine-1");
		await successor();
		expect(backend.latestEngineInstance()).toBe("engine-2");
		await before();
		expect(backend.latestEngineInstance()).toBeUndefined();
		await engine.restart("engine-2");
		expect(backend.latestEngineInstance()).toBe("engine-2");
	});

	for (const path of Object.keys(PATHS) as Path[])
		for (const says of ["idle", "nothing"] as const)
			for (const instance of ["engine-1", undefined])
				test(`${path}: an engine that looks younger than the marker, reporting ${says}, still owes the Start (${instance ?? "unnamed"})`, async () => {
					const engine = legacyEngine(instance, pathOptions(path));
					await PATHS[path](engine, "dropped after the write");
					engine.looksYounger(says);
					await expectHeld(engine);
				});

	describe("with the Stop held", () => {
		/** The Stop's own query reads unknown and its fallback Stop is lost. */
		const heldStop = async (instance: string | undefined) => {
			const engine = legacyEngine(instance, { stopDrops: 1 });
			engine.observe("unknown");
			await PATHS["operator Stop during dispatch"](engine, "timed out");
			expect(engine.marked()).toBe(true);
			return engine;
		};

		for (const instance of ["engine-1", undefined])
			test(`an engine that looks younger than the marker still owes the Start (${instance ?? "unnamed"})`, async () => {
				const engine = await heldStop(instance);
				engine.looksYounger("idle");
				await expectHeld(engine);
			});

		for (const [by, act] of [
			[
				"the periodic check",
				async (engine: Engine) => {
					await engine.session.reconcileLostSession(() => true);
					await Bun.sleep(5);
				},
			],
			[
				"an operator's retry",
				async (engine: Engine) => {
					// The box is released; the Stop that was lost stays unconfirmed.
					expect(await engine.session.stop("operator")).toMatchObject({
						confirmation: "unconfirmed",
					});
				},
			],
		] as const)
			test(`a replacement releases the box through ${by}`, async () => {
				const engine = await heldStop("engine-1");
				engine.observe("idle");
				await engine.restart("engine-2");
				await act(engine);
				expect(engine.session.snapshot().state).toBe("idle");
				expect(engine.marked()).toBe(false);
				expect((await startAgain(engine)).result).toBe("started");
			});
	});

	for (const instances of [["engine-1", "engine-2"], [undefined]])
		test(`a session an older connection reports late settles nothing (${instances.join(" to ") || "unnamed"})`, async () => {
			const engine = legacyEngine(instances[0], { stopDrops: 1 });
			const arrives = await engine.delayedSighting();
			await engine.restart(instances.at(-1));
			const first = engine.starting();
			await engine.dispatched;
			await arrives();
			engine.failStart(dropped());
			expect((await first).result).toBe("failed");
			await expectHeld(engine);
		});

	test("a replacement met while the launch is still out is read once the launch is over", async () => {
		const engine = legacyEngine("engine-1", { stopDeadlineMs: 20 });
		const first = engine.starting();
		await engine.dispatched;
		// The operator's Stop gives up waiting for the Start's answer.
		expect(await engine.session.stop("operator")).toMatchObject({
			result: "stop_failed",
		});
		// A new engine process ends the debt while the launch still blocks a read.
		await engine.restart("engine-2");
		await engine.session.reconcileLostSession(() => true);
		await Bun.sleep(2);
		// The Start's answer is lost; its launch retires.
		engine.failStart(dropped());
		await first;
		await Bun.sleep(5);
		await engine.session.reconcileLostSession(() => true);
		await Bun.sleep(5);
		expect(engine.session.snapshot().state).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});

	test("the Start's own late answer, opened after its launch was cut, is Stopped and settles idle", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		const first = engine.starting();
		await engine.dispatched;
		engine.expire();
		expect((await first).result).toBe("failed");
		expect(engine.session.snapshot().state).toBe("reconciling");
		const before = engine.stops();
		// The cut launch's session opens late; nothing else reads the engine.
		engine.observe("streaming");
		engine.openStart();
		await Bun.sleep(5);
		expect(engine.stops()).toBeGreaterThan(before);
		expect(engine.session.snapshot().state).toBe("idle");
		expect(engine.session.streamLiveness()).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});

	test("the Start's own late answer, opened after the engine already ended it, settles idle", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		const first = engine.starting();
		await engine.dispatched;
		engine.expire();
		await first;
		expect(await engine.session.reconcile()).not.toBe("idle");
		engine.openStart();
		await Bun.sleep(5);
		expect(engine.session.snapshot().state).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});
});

describe("what is not owed", () => {
	test("an authority peer's lost Start is settled by its Stop, not owed", async () => {
		const engine = legacyEngine("engine-1", { authority: true, stopDrops: 1 });
		const first = engine.starting();
		await engine.dispatched;
		engine.failStart(dropped());
		expect((await first).result).toBe("failed");
		await Bun.sleep(5);
		expect(await engine.session.reconcile()).toBe("idle");
		expect((await startAgain(engine)).result).toBe("started");
	});

	test("no second Start is written while one is owed", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		await PATHS["automatic rollback"](engine, "dropped after the write");
		await engine.session.reconcile();
		let launched = false;
		const second = await engine.session.start({
			origin: "ui",
			launch: async () => {
				launched = true;
			},
		});
		expect(second.result).toBe("busy");
		expect(launched).toBe(false);
	});

	test("a status frame that contradicts itself is no sighting of the session", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		await PATHS["automatic rollback"](engine, "dropped after the write");
		await engine.session.reconcile();
		engine.frame({ state: "streaming", streaming: false });
		await engine.restart("engine-1");
		engine.frame(undefined);
		await engine.session.reconcileLostSession(() => true);
		await Bun.sleep(5);
		expect(await engine.session.reconcile()).not.toBe("idle");
		expect((await startAgain(engine)).result).toBe("busy");
		engine.frame({ state: "idle", streaming: true });
		await engine.restart("engine-1");
		engine.frame(undefined);
		await Bun.sleep(5);
		expect(await engine.session.reconcile()).not.toBe("idle");
		expect((await startAgain(engine)).result).toBe("busy");
	});

	test("an idle status frame while owed does not settle the box", async () => {
		const engine = legacyEngine("engine-1", { stopDrops: 1 });
		await PATHS["automatic rollback"](engine, "dropped after the write");
		await engine.session.reconcile();
		engine.session.noteEngineStatus({
			type: "status",
			state: "idle",
			streaming: false,
			seq: 2,
		} as never);
		await Bun.sleep(5);
		expect(engine.session.snapshot().state).toBe("reconciling");
		expect(engine.session.streamLiveness()).toBe("unknown");
		expect((await startAgain(engine)).result).toBe("busy");
		expect(await engine.session.stop("operator")).toMatchObject({
			result: "stop_failed",
		});
	});
});
