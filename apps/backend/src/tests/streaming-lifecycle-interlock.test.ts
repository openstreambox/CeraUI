/**
 * LifecycleInterlock — the streaming-admission ↔ modem-lifecycle mutual
 * exclusion, proven in BOTH race orders plus the no-deadlock guarantee.
 *
 * The `"modem-transition"` side is driven by TEST-ONLY callers here: wiring it
 * into the real USB-mode-switch flow is the next todo's job, and this suite
 * proves the primitive and its streaming-side integration ahead of it.
 */

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";

import { call } from "@orpc/server";
import {
	initMockService,
	resetMockState,
	setStreamingState,
	stopMockService,
} from "../mocks/mock-service.ts";
import {
	beginLinkTeardownWait,
	currentLifecycleHolder,
	globalStreamHold,
	isLifecycleHeld,
	LINK_TEARDOWN_MAX_HOLD_MS,
	type LifecycleAdmission,
	type LifecycleLease,
	leaseRefusal,
	linkTeardownSettled,
	MODEM_TRANSITION_ACTIVE,
	onModemHoldRelease,
	resetLifecycleInterlock,
	START_MODEM_ADMISSION_WAIT_MS,
	STREAMING_ACTIVE,
	setMutationBlocks,
	startedStreamCount,
	tryAcquireLifecycle,
	tryAcquireLinkTeardown,
	tryAcquireModemJournalKey,
	tryAcquireModemMutation,
	withLifecycleLock,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	beginRecoveryBarrier,
	isRecoveryPending,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { streamingStartProcedure } from "../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

function deferred(): {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
} {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise?.() };
}

async function settleMicrotasks(): Promise<void> {
	for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

function attemptIds(): () => string {
	let next = 0;
	return () => `attempt-${++next}`;
}

function expectAdmitted(admission: LifecycleAdmission): LifecycleLease {
	if (!admission.admitted) {
		throw new Error(
			`expected admission, got a refusal from ${admission.heldBy}`,
		);
	}
	return admission.lease;
}

function interlockedOrchestrator(
	overrides: Partial<
		Parameters<typeof createStreamSessionOrchestrator>[0]
	> = {},
) {
	return createStreamSessionOrchestrator({
		createAttemptId: attemptIds(),
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		...overrides,
	});
}

const realLinkTeardown = {
	held: () => linkTeardownSettled() !== undefined,
	onRelease: onModemHoldRelease,
	beginWait: beginLinkTeardownWait,
	budgetMs: 60_000,
};
const modemAdmissionWait = streamSessionProductionDeps.modemAdmissionWait;
if (modemAdmissionWait === undefined)
	throw new Error("expected modem admission wiring");

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

describe("lifecycle interlock — the primitive", () => {
	beforeEach(() => resetLifecycleInterlock());
	afterEach(() => resetLifecycleInterlock());

	test("one refusal table serves both directions", () => {
		expect(leaseRefusal("streaming")).toBe(STREAMING_ACTIVE);
		expect(leaseRefusal("modem-transition")).toBe(MODEM_TRANSITION_ACTIVE);
		expect(MODEM_TRANSITION_ACTIVE).toBe("MODEM_TRANSITION_ACTIVE");
		// The SAME token `modems.setUsbMode` already answers for a LIVE stream, so
		// the admission window and the running stream refuse identically.
		expect(STREAMING_ACTIVE).toBe("streaming_active");
	});

	test("a held interlock refuses the other holder and names who holds it", () => {
		const lease = expectAdmitted(tryAcquireLifecycle("streaming"));

		expect(tryAcquireLifecycle("modem-transition")).toEqual({
			admitted: false,
			heldBy: "streaming",
			refusal: STREAMING_ACTIVE,
		});
		expect(currentLifecycleHolder()).toBe("streaming");

		lease.release();
		expect(isLifecycleHeld()).toBe(false);
		expectAdmitted(tryAcquireLifecycle("modem-transition")).release();
	});

	test("the exclusion is symmetric — a transition refuses an admission", () => {
		const lease = expectAdmitted(tryAcquireLifecycle("modem-transition"));

		expect(tryAcquireLifecycle("streaming")).toEqual({
			admitted: false,
			heldBy: "modem-transition",
			refusal: MODEM_TRANSITION_ACTIVE,
		});

		lease.release();
		expectAdmitted(tryAcquireLifecycle("streaming")).release();
	});

	test("release is idempotent, and a stale release never frees a later holder", () => {
		const stale = expectAdmitted(tryAcquireLifecycle("streaming"));
		stale.release();
		stale.release();
		expect(isLifecycleHeld()).toBe(false);

		const later = expectAdmitted(tryAcquireLifecycle("modem-transition"));
		stale.release();
		expect(currentLifecycleHolder()).toBe("modem-transition");
		later.release();
		expect(isLifecycleHeld()).toBe(false);
	});

	test("withLifecycleLock releases under a THROW, so the next acquire succeeds", async () => {
		let caught: unknown;
		try {
			await withLifecycleLock("streaming", async () => {
				throw new Error("engine start blew up after admission");
			});
		} catch (error) {
			caught = error;
		}

		expect((caught as Error | undefined)?.message).toBe(
			"engine start blew up after admission",
		);
		expect(isLifecycleHeld()).toBe(false);
		expectAdmitted(tryAcquireLifecycle("modem-transition")).release();
	});

	test("withLifecycleLock refuses WITHOUT running the guarded operation", async () => {
		const held = expectAdmitted(tryAcquireLifecycle("streaming"));
		let ran = false;

		const outcome = await withLifecycleLock("modem-transition", async () => {
			ran = true;
			return "never";
		});

		expect(outcome).toEqual({ acquired: false, refusal: STREAMING_ACTIVE });
		expect(ran).toBe(false);
		held.release();
	});
});

describe("lifecycle interlock — streaming admission (both race orders)", () => {
	beforeEach(() => resetLifecycleInterlock());
	afterEach(() => resetLifecycleInterlock());

	test("race order A: a start attempted DURING a modem transition is refused, and never launches", async () => {
		const transition = expectAdmitted(tryAcquireLifecycle("modem-transition"));
		const orchestrator = interlockedOrchestrator();
		let launches = 0;

		const result = await orchestrator.start({
			origin: "ui",
			launch: async () => {
				launches += 1;
			},
		});

		expect(launches).toBe(0);
		// The class is `modem_transition_active`, NOT the generic `start_invalid`:
		// the frontend renders `live.startFailure.class.<class>`, so the generic
		// class would tell an operator whose modem is merely re-enumerating to
		// "check your settings" — wrong advice for a bounded, self-clearing race.
		expect(result).toEqual({
			result: "failed",
			attemptId: "attempt-1",
			failure: {
				attemptId: "attempt-1",
				phase: "params",
				class: "modem_transition_active",
				code: MODEM_TRANSITION_ACTIVE,
				retriable: false,
			},
		});
		expect(orchestrator.snapshot().state).toBe("idle");
		expect(currentLifecycleHolder()).toBe("modem-transition");

		transition.release();
	});

	test("a start during a link teardown waits for the down instead of failing, then is admitted", async () => {
		const teardown = tryAcquireLinkTeardown();
		if (teardown === undefined) throw new Error("expected the teardown hold");
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: realLinkTeardown,
		});
		let launches = 0;

		const starting = orchestrator.start({
			origin: "restoration",
			launch: async () => {
				launches += 1;
			},
		});
		await settleMicrotasks();
		expect(launches).toBe(0);
		expect(currentLifecycleHolder()).toBe("modem-transition");

		teardown.release();
		expect(await starting).toEqual({
			result: "started",
			attemptId: "attempt-1",
		});
		expect(launches).toBe(1);
		expect(isLifecycleHeld()).toBe(false);
	});

	test("restoration rechecks all active mutations after a release and ignores a journal-only owner", async () => {
		const journal = tryAcquireModemJournalKey("journal-only");
		const upgraded = tryAcquireModemJournalKey("usb-preparation");
		const ordinary = tryAcquireModemMutation("registering-modem");
		if (journal === undefined || upgraded === undefined || !ordinary.admitted)
			throw new Error("expected the modem leases");
		expect(upgraded.tryUpgrade()).toBe(true);
		const orchestrator = interlockedOrchestrator({ modemAdmissionWait });
		let launches = 0;
		const restoring = orchestrator.start({
			origin: "restoration",
			launch: async () => {
				launches += 1;
			},
		});
		await settleMicrotasks();
		ordinary.lease.release();
		await settleMicrotasks();
		expect(launches).toBe(0);
		upgraded.release();
		expect((await restoring).result).toBe("started");
		expect(launches).toBe(1);
		journal.release();
	});

	test.each([
		"ui",
		"autostart",
		"remote-control",
		"set-profile",
		"link-recovery",
	] as const)(
		"a %s start waits for a running modem change, then starts",
		async (origin) => {
			const change = tryAcquireModemMutation("registering-modem");
			if (!change.admitted) throw new Error("expected the modem lease");
			const orchestrator = interlockedOrchestrator({
				modemAdmissionWait,
				blockingMutation: globalStreamHold,
			});
			let launches = 0;
			const starting = orchestrator.start({
				origin,
				launch: async () => {
					launches += 1;
				},
			});
			await settleMicrotasks();
			expect(launches).toBe(0);
			change.lease.release();
			expect(await starting).toMatchObject({ result: "started" });
			expect(launches).toBe(1);
			expect(isLifecycleHeld()).toBe(false);
		},
	);

	test("a start on a live stream answers busy at once during a modem change", async () => {
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait,
			blockingMutation: globalStreamHold,
		});
		await orchestrator.start({ origin: "ui", launch: async () => {} });
		const change = tryAcquireModemMutation("registering-modem");
		if (!change.admitted) throw new Error("expected the modem lease");
		const duplicate = orchestrator.start({
			origin: "ui",
			launch: async () => {
				throw new Error("a duplicate Start must never launch");
			},
		});
		try {
			expect(
				await Promise.race([duplicate, Bun.sleep(20).then(() => "waiting")]),
			).toMatchObject({ result: "busy" });
			expect(orchestrator.snapshot().state).toBe("streaming");
		} finally {
			change.lease.release();
			await duplicate;
		}
	});

	test.each(["Stop", "replay"] as const)(
		"restoration leaves its modem wait as soon as %s intervenes",
		async (interruption) => {
			const lease = tryAcquireModemMutation("registering-modem");
			if (!lease.admitted) throw new Error("expected a mutation lease");
			const orchestrator = interlockedOrchestrator({
				modemAdmissionWait,
				recoveryPending: isRecoveryPending,
			});
			const restoring = orchestrator.start({
				origin: "restoration",
				launch: async () => {
					throw new Error("unexpected launch");
				},
			});
			try {
				await settleMicrotasks();
				if (interruption === "Stop") await orchestrator.stop("operator");
				else beginRecoveryBarrier();
				expect(
					await Promise.race([restoring, Bun.sleep(0).then(() => "waiting")]),
				).toMatchObject(
					interruption === "Stop"
						? { result: "cancelled" }
						: { result: "failed", failure: { class: "recovery_pending" } },
				);
			} finally {
				lease.lease.release();
				await restoring;
				resetRecoveryBarrier();
			}
		},
	);

	test.each(["restoration", "ui"] as const)(
		"a %s start returns the existing refusal while a mutation still holds admission",
		async (origin) => {
			const mutation = tryAcquireModemMutation("registering-modem");
			if (!mutation.admitted) throw new Error("expected the modem lease");
			const beginWait = spyOn(modemAdmissionWait, "beginWait");
			let releaseListeners = 0;
			const orchestrator = interlockedOrchestrator({
				modemAdmissionWait: {
					...modemAdmissionWait,
					budgetMs: 20,
					onRelease: (listener) => {
						const remove = modemAdmissionWait.onRelease(listener);
						releaseListeners += 1;
						return () => {
							remove();
							releaseListeners -= 1;
						};
					},
				},
			});
			const launch = async () => {
				throw new Error("a refused Start must never launch");
			};
			try {
				const result = await orchestrator.start({ origin, launch });
				expect(result).toMatchObject({
					result: "failed",
					failure: { class: "modem_transition_active" },
				});
				expect(beginWait).toHaveBeenCalledTimes(1);
				expect(releaseListeners).toBe(0);
			} finally {
				beginWait.mockRestore();
				mutation.lease.release();
			}
		},
	);

	test("a streaming block published while restoration waits still refuses admission", async () => {
		const mutation = tryAcquireModemMutation("registering-modem");
		if (!mutation.admitted) throw new Error("expected the modem lease");
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait,
			blockingMutation: globalStreamHold,
		});
		const restoring = orchestrator.start({
			origin: "restoration",
			launch: async () => {
				throw new Error("a blocked Start must never launch");
			},
		});
		await settleMicrotasks();
		setMutationBlocks([
			{
				stableKey: "registering-modem",
				refusal: "mutation_in_progress",
				blocksStreaming: true,
			},
		]);
		mutation.lease.release();
		expect(await restoring).toMatchObject({
			result: "failed",
			failure: { class: "mutation_blocked" },
		});
	});

	test("a start that outlasts its wait is told a modem change is running, not that one failed", async () => {
		const change = tryAcquireModemMutation("registering-modem");
		if (!change.admitted) throw new Error("expected the modem lease");
		setMutationBlocks([
			{
				stableKey: "registering-modem",
				refusal: "mutation_in_progress",
				blocksStreaming: true,
			},
		]);
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: { ...modemAdmissionWait, budgetMs: 20 },
			blockingMutation: globalStreamHold,
		});
		try {
			expect(
				await orchestrator.start({
					origin: "ui",
					launch: async () => {
						throw new Error("a refused Start must never launch");
					},
				}),
			).toMatchObject({
				result: "failed",
				failure: { class: "modem_transition_active" },
			});
		} finally {
			change.lease.release();
		}
	});

	test("a start refuses a modem change that lost its lease before the wait was asked", async () => {
		const change = tryAcquireModemMutation("interrupted-modem");
		if (!change.admitted) throw new Error("expected the modem lease");
		setMutationBlocks([
			{
				stableKey: "interrupted-modem",
				refusal: "mutation_in_progress",
				blocksStreaming: true,
			},
		]);
		const engineRead = Promise.withResolvers<"idle">();
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait,
			blockingMutation: globalStreamHold,
			// The Start reads the engine first, and the change ends meanwhile.
			initialLiveness: "unknown",
			queryRuntime: () => engineRead.promise,
		});
		const starting = orchestrator.start({
			origin: "ui",
			launch: async () => {
				throw new Error("a blocked Start must never launch");
			},
		});
		await settleMicrotasks();
		change.lease.release();
		engineRead.resolve("idle");
		expect(await starting).toMatchObject({
			result: "failed",
			failure: { class: "mutation_blocked" },
		});
	});

	test("restoration refuses an unresolved journal row with no live lease", async () => {
		setMutationBlocks([
			{
				stableKey: "interrupted-modem",
				refusal: "mutation_in_progress",
				blocksStreaming: true,
			},
		]);
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait,
			blockingMutation: globalStreamHold,
		});
		expect(
			await orchestrator.start({
				origin: "restoration",
				launch: async () => {
					throw new Error("unexpected launch");
				},
			}),
		).toMatchObject({
			result: "failed",
			failure: { class: "mutation_blocked" },
		});
	});

	test("a link teardown is refused while a start is being admitted", async () => {
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: realLinkTeardown,
		});
		const launched = deferred();
		const releaseLaunch = deferred();
		const starting = orchestrator.start({
			origin: "ui",
			launch: async () => {
				launched.resolve();
				await releaseLaunch.promise;
			},
		});
		await launched.promise;

		expect(tryAcquireLinkTeardown()).toBeUndefined();
		expect(linkTeardownSettled()).toBeUndefined();

		releaseLaunch.resolve();
		expect((await starting).result).toBe("started");
		const teardown = tryAcquireLinkTeardown();
		expect(teardown?.holder).toBe("modem-transition");
		teardown?.release();
		teardown?.release();
		expect(isLifecycleHeld()).toBe(false);
		expect(linkTeardownSettled()).toBeUndefined();
	});

	test("an operator stop during the teardown wait cancels the start before admission", async () => {
		const teardown = tryAcquireLinkTeardown();
		if (teardown === undefined) throw new Error("expected the teardown hold");
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: realLinkTeardown,
		});
		let launches = 0;
		const starting = orchestrator.start({
			origin: "ui",
			launch: async () => {
				launches += 1;
			},
		});
		await settleMicrotasks();
		await orchestrator.stop("operator");
		teardown.release();
		expect((await starting).result).toBe("cancelled");
		expect(launches).toBe(0);
		expect(isLifecycleHeld()).toBe(false);
	});

	test("a start asks again after every wake: a second teardown is waited out too", async () => {
		let wake = () => {};
		let phase = 0;
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: {
				held: () => phase < 2,
				onRelease: (listener) => {
					wake = listener;
					return () => {
						wake = () => {};
					};
				},
				beginWait: () => () => {},
				budgetMs: 60_000,
			},
		});
		let launches = 0;
		const starting = orchestrator.start({
			origin: "ui",
			launch: async () => {
				launches += 1;
			},
		});
		phase = 1;
		wake();
		await settleMicrotasks();
		expect(launches).toBe(0);
		phase = 2;
		wake();
		expect((await starting).result).toBe("started");
		expect(launches).toBe(1);
	});

	test("no new teardown begins while a start waits for one", async () => {
		const teardown = tryAcquireLinkTeardown();
		if (teardown === undefined) throw new Error("expected the teardown hold");
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: realLinkTeardown,
		});
		let launches = 0;
		const starting = orchestrator.start({
			origin: "ui",
			launch: async () => {
				launches += 1;
			},
		});
		await settleMicrotasks();
		teardown.release();
		// Same tick as the release, before the waiting start resumes.
		expect(tryAcquireLinkTeardown()).toBeUndefined();
		expect((await starting).result).toBe("started");
		expect(launches).toBe(1);
		const later = tryAcquireLinkTeardown();
		expect(later?.holder).toBe("modem-transition");
		later?.release();
	});

	test("a start whose wait budget runs out is refused as a modem transition, never launched", async () => {
		const teardown = tryAcquireLinkTeardown(60_000);
		if (teardown === undefined) throw new Error("expected the teardown hold");
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: { ...realLinkTeardown, budgetMs: 20 },
		});
		let launches = 0;
		const result = await orchestrator.start({
			origin: "ui",
			launch: async () => {
				launches += 1;
			},
		});
		expect(launches).toBe(0);
		expect(result.result).toBe("failed");
		if (result.result === "failed")
			expect(result.failure.class).toBe("modem_transition_active");
		teardown.release();
	});

	test("the modem wait budget covers a full dead-bearer teardown", () => {
		expect(LINK_TEARDOWN_MAX_HOLD_MS).toBeLessThan(
			START_MODEM_ADMISSION_WAIT_MS,
		);
	});

	test("a forward wall-clock step during the wait does not end it while the hold is live", async () => {
		const teardown = tryAcquireLinkTeardown(60_000);
		if (teardown === undefined) throw new Error("expected the teardown hold");
		const orchestrator = interlockedOrchestrator({
			modemAdmissionWait: { ...realLinkTeardown, budgetMs: 5_000 },
		});
		const realNow = Date.now;
		let reads = 0;
		// An NTP step lands right after the wait starts.
		const clock = spyOn(Date, "now").mockImplementation(
			() => realNow() + (reads++ === 0 ? 0 : 3_600_000),
		);
		let launches = 0;
		try {
			const starting = orchestrator.start({
				origin: "ui",
				launch: async () => {
					launches += 1;
				},
			});
			await settleMicrotasks();
			expect(launches).toBe(0);
			teardown.release();
			expect((await starting).result).toBe("started");
			expect(launches).toBe(1);
		} finally {
			clock.mockRestore();
			teardown.release();
		}
	});

	test("a teardown hold releases itself at its bound", async () => {
		const teardown = tryAcquireLinkTeardown(10);
		expect(teardown).toBeDefined();
		const settled = linkTeardownSettled();
		expect(settled).toBeDefined();
		await settled;
		expect(isLifecycleHeld()).toBe(false);
		expect(linkTeardownSettled()).toBeUndefined();
	});

	test("the test reset wakes a waiting start and clears the waiting count", async () => {
		const teardown = tryAcquireLinkTeardown(60_000);
		const settled = linkTeardownSettled();
		const endWait = beginLinkTeardownWait();
		let woke = false;
		void settled?.then(() => {
			woke = true;
		});
		resetLifecycleInterlock();
		await settleMicrotasks();
		expect(woke).toBe(true);
		expect(linkTeardownSettled()).toBeUndefined();
		const next = tryAcquireLinkTeardown();
		expect(next).toBeDefined();
		next?.release();
		endWait();
		teardown?.release();
	});

	test("a stream counts as started once it is live, a Start that fails does not", async () => {
		const orchestrator = interlockedOrchestrator({
			onStreamCommitted: () =>
				streamSessionProductionDeps.onStreamCommitted?.(() => false),
		});
		const before = startedStreamCount();
		expectAdmitted(tryAcquireLifecycle("modem-transition")).release();
		expect(
			await orchestrator.start({
				origin: "restoration",
				launch: async () => {
					expect(currentLifecycleHolder()).toBe("streaming");
					throw new Error("relay unreachable");
				},
			}),
		).toMatchObject({ result: "failed" });
		expect(startedStreamCount()).toBe(before);
		await orchestrator.reconcile();
		expect(
			await orchestrator.start({
				origin: "restoration",
				launch: async () => {
					expect(startedStreamCount()).toBe(before);
				},
			}),
		).toMatchObject({ result: "started" });
		expect(startedStreamCount()).toBe(before + 1);
	});

	test("race order B: a transition attempted DURING an admitted start is refused until it settles", async () => {
		const orchestrator = interlockedOrchestrator();
		const launched = deferred();
		const releaseLaunch = deferred();

		const starting = orchestrator.start({
			origin: "ui",
			launch: async () => {
				launched.resolve();
				await releaseLaunch.promise;
			},
		});
		await launched.promise;
		await settleMicrotasks();

		expect(currentLifecycleHolder()).toBe("streaming");
		expect(tryAcquireLifecycle("modem-transition")).toEqual({
			admitted: false,
			heldBy: "streaming",
			refusal: STREAMING_ACTIVE,
		});

		releaseLaunch.resolve();
		expect(await starting).toEqual({
			result: "started",
			attemptId: "attempt-1",
		});

		expect(isLifecycleHeld()).toBe(false);
		expectAdmitted(tryAcquireLifecycle("modem-transition")).release();
	});

	test("the interlock sits AFTER the duplicate-start rejection — a duplicate keeps its own busy answer", async () => {
		const orchestrator = interlockedOrchestrator();
		const launched = deferred();
		const releaseLaunch = deferred();

		const first = orchestrator.start({
			origin: "ui",
			launch: async () => {
				launched.resolve();
				await releaseLaunch.promise;
			},
		});
		await launched.promise;
		await settleMicrotasks();

		// The lease IS held by this orchestrator's own admission, so an acquire
		// placed ahead of the duplicate check would answer `streaming_active` here.
		const duplicate = await orchestrator.start({
			origin: "ui",
			launch: async () => {
				throw new Error("a duplicate start must never launch");
			},
		});
		expect(duplicate).toEqual({ result: "busy", attemptId: "attempt-2" });

		releaseLaunch.resolve();
		await first;
	});

	// A throwing LAUNCH is caught by the retry runner and returned as a typed
	// `failed`, so it exercises the ordinary return path — not the `finally`.
	test("a launch that fails still releases the lease — the next start is admitted", async () => {
		const orchestrator = interlockedOrchestrator();

		const failed = await orchestrator.start({
			origin: "ui",
			launch: async () => {
				throw new Error("engine start blew up after admission");
			},
		});

		expect(failed.result).toBe("failed");
		expect(isLifecycleHeld()).toBe(false);
		// An unclassified post-admission failure leaves engine liveness UNKNOWN
		// (D207); the engine's own idle reply is the evidence that re-admits Start.
		await orchestrator.reconcile();

		let launches = 0;
		const next = await orchestrator.start({
			origin: "ui",
			launch: async () => {
				launches += 1;
			},
		});
		expect(next.result).toBe("started");
		expect(launches).toBe(1);
		expect(isLifecycleHeld()).toBe(false);
	});

	test("an admission that THROWS mid-flight still releases the lease (finally, not the return path)", async () => {
		const orchestrator = interlockedOrchestrator({
			setStreamingStatus: (streaming) => {
				if (streaming) throw new Error("bookkeeping blew up mid-admission");
			},
		});

		await expect(
			orchestrator.start({ origin: "ui", launch: async () => {} }),
		).rejects.toThrow("bookkeeping blew up mid-admission");

		expect(isLifecycleHeld()).toBe(false);
		expectAdmitted(tryAcquireLifecycle("modem-transition")).release();
	});

	test("an orchestrator with no interlock dep never touches the process-wide lease", async () => {
		const orchestrator = createStreamSessionOrchestrator({
			createAttemptId: attemptIds(),
			setStreamingStatus: () => {},
			stopRuntime: async () => {},
			queryRuntime: async () => "idle",
		});
		const transition = expectAdmitted(tryAcquireLifecycle("modem-transition"));

		const result = await orchestrator.start({
			origin: "ui",
			launch: async () => {},
		});

		expect(result.result).toBe("started");
		expect(currentLifecycleHolder()).toBe("modem-transition");
		transition.release();
	});
});

describe("lifecycle interlock — the production streaming.start wiring", () => {
	const savedMockMode = process.env.MOCK_MODE;
	const savedNodeEnv = process.env.NODE_ENV;

	beforeAll(() => {
		process.env.MOCK_MODE = "true";
		initMockService("multi-modem-wifi");
	});
	beforeEach(() => {
		resetLifecycleInterlock();
		setStreamingState(false);
		updateStatus(false);
	});
	afterEach(() => {
		resetLifecycleInterlock();
		setStreamingState(false);
		updateStatus(false);
		resetMockState();
	});
	afterAll(() => {
		stopMockService();
		if (savedMockMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = savedMockMode;
		if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = savedNodeEnv;
	});

	test("the real streaming.start is refused with MODEM_TRANSITION_ACTIVE while a transition holds the lease", async () => {
		const transition = expectAdmitted(tryAcquireLifecycle("modem-transition"));
		try {
			const result = await call(
				streamingStartProcedure,
				{},
				{ context: makeContext() },
			);

			expect(result).toMatchObject({
				success: false,
				is_streaming: false,
				error: MODEM_TRANSITION_ACTIVE,
			});
		} finally {
			transition.release();
		}
	});

	// The release path is deliberately NOT driven through the real procedure: an
	// admitted start arms the restoration marker and leaves the production
	// orchestrator `streaming`, which would leak state into every later suite in
	// the same `bun test` process. It is proven against the orchestrator above.
	test("the refusal costs the production orchestrator nothing — the next start is admitted", async () => {
		const transition = expectAdmitted(tryAcquireLifecycle("modem-transition"));
		await call(streamingStartProcedure, {}, { context: makeContext() });
		transition.release();

		expect(isLifecycleHeld()).toBe(false);
		expectAdmitted(tryAcquireLifecycle("streaming")).release();
	});
});
