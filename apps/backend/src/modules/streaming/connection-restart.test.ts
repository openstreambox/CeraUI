import { describe, expect, test } from "bun:test";
import type { IngestPublisher } from "../network/ingest-publisher.ts";
import {
	type ConnectionRestartDeps,
	createAutoRestart,
	requestConnectionRestart,
} from "./connection-restart.ts";
import {
	createNetworkInputRecovery,
	GONE_CONFIRM_MS,
	RETURN_GRACE_MS,
	STALL_CONFIRM_MS,
} from "./network-input-recovery.ts";
import { createStaleLinkNotice } from "./stale-link-notice.ts";

/** A Stop that settled the session itself, so the restart holds the claim. */
function claimed(
	stop: () => Promise<{ readonly result: string }>,
): ConnectionRestartDeps["stop"] {
	return () => ({ stopped: stop(), current: () => true });
}

function fixture(overrides: Partial<ConnectionRestartDeps> = {}) {
	const calls: string[] = [];
	const notice = createStaleLinkNotice({
		now: () => 0,
		token: () => "tok",
		show: () => {},
		remove: () => calls.push("remove"),
		log: () => {},
	});
	let generation: number | undefined = 9;
	let intent = true;
	const deps: ConnectionRestartDeps = {
		generation: () => generation,
		take: notice.take,
		isStreaming: () => true,
		restartable: () => true,
		captureStopIntent: () => () => intent,
		beginRestart: () => {
			calls.push("restarting");
			return () => calls.push("restarted");
		},
		stop: claimed(async () => {
			calls.push("stop");
			return { result: "stopped" };
		}),
		start: async () => {
			calls.push("start");
			return { result: "started" };
		},
		announce: (kind) => calls.push(`announce:${kind}`),
		reconnect: (stillWanted, failure) => {
			calls.push(
				stillWanted()
					? failure.totalLoss
						? "reconnect:total-loss"
						: failure.inputReturned
							? "reconnect:input-returned"
							: failure.inputLost
								? "reconnect:input-lost"
								: "reconnect"
					: "reconnect:unwanted",
			);
		},
		announceFailure: (failed) => calls.push(`failed:${failed}`),
		holdRestoration: () => () => calls.push("spend-restoration"),
		log: () => {},
		...overrides,
	};
	return {
		deps,
		notice,
		calls,
		setGeneration: (next: number | undefined) => {
			generation = next;
		},
		operatorStops: () => {
			intent = false;
		},
	};
}

describe("restart connection tap", () => {
	test("a current offer restarts the whole session: Stop, then Start", async () => {
		const f = fixture();
		f.notice.offer(9, { count: 1 });
		const request = requestConnectionRestart("tok", f.deps);
		expect(request.output).toEqual({ success: true, result: "restarting" });
		expect(await request.done).toBe("started");
		// The operator asked for it: no announcement afterwards.
		expect(f.calls).toEqual([
			"remove",
			"restarting",
			"stop",
			"start",
			"restarted",
		]);
	});

	test("the restart spends its release when it ends, started or not", async () => {
		for (const result of ["stopped", "stop_failed"]) {
			const calls: string[] = [];
			const f = fixture({
				stop: () => ({
					stopped: Promise.resolve({ result }),
					current: () => true,
					retire: () => calls.push("retire"),
				}),
				start: async () => {
					calls.push("start");
					return { result: "started" };
				},
			});
			f.notice.offer(9, { count: 1 });
			await requestConnectionRestart("tok", f.deps).done;
			expect(calls).toEqual(
				result === "stopped" ? ["start", "retire"] : ["retire"],
			);
		}
	});

	test("nothing restarts without the offer that is on screen", async () => {
		const f = fixture();
		const request = requestConnectionRestart("tok", f.deps);
		expect(request.output).toEqual({
			success: false,
			result: "refused",
			error: "offer_not_current",
		});
		await request.done;
		expect(f.calls).toEqual([]);
	});

	test("an offer from an earlier session is refused", async () => {
		const f = fixture();
		f.notice.offer(9, { count: 1 });
		f.setGeneration(10);
		expect(requestConnectionRestart("tok", f.deps).output).toEqual({
			success: false,
			result: "refused",
			error: "offer_not_current",
		});
		f.setGeneration(undefined);
		expect(requestConnectionRestart("tok", f.deps).output).toEqual({
			success: false,
			result: "refused",
			error: "offer_not_current",
		});
		expect(f.calls).toEqual([]);
	});

	test("no restart when the stream is not running", async () => {
		const f = fixture({ isStreaming: () => false });
		f.notice.offer(9, { count: 1 });
		expect(requestConnectionRestart("tok", f.deps).output).toEqual({
			success: false,
			result: "refused",
			error: "offer_not_current",
		});
		expect(f.calls).toEqual([]);
	});

	test("a second tap does not restart twice", async () => {
		const f = fixture();
		f.notice.offer(9, { count: 1 });
		await requestConnectionRestart("tok", f.deps).done;
		const again = requestConnectionRestart("tok", f.deps);
		expect(again.output).toEqual({
			success: false,
			result: "refused",
			error: "offer_not_current",
		});
		await again.done;
		expect(f.calls.filter((call) => call === "stop")).toHaveLength(1);
	});

	test("an operator Stop during the restart wins: no Start", async () => {
		const f = fixture();
		f.deps = {
			...f.deps,
			stop: claimed(async () => {
				f.calls.push("stop");
				f.operatorStops();
				return { result: "stopped" };
			}),
		};
		f.notice.offer(9, { count: 1 });
		expect(await requestConnectionRestart("tok", f.deps).done).toBe(
			"cancelled",
		);
		// The operator chose the Stop: no failure notice.
		expect(f.calls).toEqual(["remove", "restarting", "stop", "restarted"]);
	});

	test("a cancelled Start spends the marker of the session the restart stopped", async () => {
		// Another Start or the engine ended the new Start: a later heal must not
		// bring the stopped stream back.
		const f = fixture({ start: async () => ({ result: "cancelled" }) });
		f.notice.offer(9, { count: 1 });
		expect(await requestConnectionRestart("tok", f.deps).done).toBe(
			"cancelled",
		);
		expect(f.calls).toEqual([
			"remove",
			"restarting",
			"stop",
			"spend-restoration",
			"restarted",
		]);
	});

	test("a Start that started or failed leaves the marker to the session and the window", async () => {
		for (const result of ["started", "failed"]) {
			const f = fixture({ start: async () => ({ result }) });
			f.notice.offer(9, { count: 1 });
			await requestConnectionRestart("tok", f.deps).done;
			expect(f.calls).not.toContain("spend-restoration");
		}
	});

	test("a failed Stop does not start", async () => {
		const f = fixture({
			stop: claimed(async () => ({ result: "stop_failed" })),
		});
		f.notice.offer(9, { count: 1 });
		expect(await requestConnectionRestart("tok", f.deps).done).toBe(
			"stop_failed",
		);
		// Said once the restarting status has dropped, never in silence.
		expect(f.calls).toEqual([
			"remove",
			"restarting",
			"restarted",
			"failed:stop",
		]);
	});

	test.each(["busy", "failed", "rejected"])(
		"a Start that ends %s after the Stop hands the stream to the reconnect window before the restarting status drops",
		async (result) => {
			const f = fixture({
				start: async () => {
					f.calls.push("start");
					return { result };
				},
			});
			f.notice.offer(9, { count: 1 });
			expect(await requestConnectionRestart("tok", f.deps).done).toBe(result);
			expect(f.calls).toEqual([
				"remove",
				"restarting",
				"stop",
				"start",
				"reconnect",
				"restarted",
			]);
		},
	);

	test("a reconnect that throws still ends the restart", async () => {
		const f = fixture({
			start: async () => ({ result: "failed" }),
			reconnect: () => {
				throw new Error("window broke");
			},
		});
		f.notice.offer(9, { count: 1 });
		expect(await requestConnectionRestart("tok", f.deps).done).toBe("failed");
		expect(f.calls.at(-1)).toBe("restarted");
	});

	test("a throw names the half that did not finish", async () => {
		const stopThrows = fixture({
			stop: claimed(async () => {
				throw new Error("engine gone");
			}),
		});
		stopThrows.notice.offer(9, { count: 1 });
		await requestConnectionRestart("tok", stopThrows.deps).done;
		expect(stopThrows.calls.at(-1)).toBe("failed:stop");
		const startThrows = fixture({
			start: async () => {
				throw new Error("engine gone");
			},
		});
		startThrows.notice.offer(9, { count: 1 });
		await requestConnectionRestart("tok", startThrows.deps).done;
		expect(startThrows.calls.slice(-2)).toEqual(["reconnect", "restarted"]);
	});

	test("production wiring: the stop failure notice says what happened, persists, and clears when a session runs", async () => {
		const notifications = await import("../ui/notifications.ts");
		const { spyOn } = await import("bun:test");
		const {
			CONNECTION_RESTART_FAILED,
			clearRestartFailureNotice,
			connectionRestartDeps,
		} = await import("./connection-restart.ts");
		const shown: Array<{
			name: string;
			type: string;
			duration: number | undefined;
			persistent: boolean | undefined;
			key: string | undefined;
		}> = [];
		const broadcast = spyOn(
			notifications,
			"notificationBroadcast",
		).mockImplementation(
			(name, type, _msg, duration, persistent, _d, _a, key) => {
				shown.push({ name, type, duration, persistent, key });
			},
		);
		const remove = spyOn(
			notifications,
			"notificationRemove",
		).mockImplementation(() => ({ remove: [] }));
		try {
			const deps = await connectionRestartDeps("link-recovery");
			deps.announceFailure("stop");
			deps.announce("new_address");
			deps.announce("reconnected");
			expect(shown).toEqual([
				{
					name: CONNECTION_RESTART_FAILED,
					type: "warning",
					duration: 0,
					persistent: true,
					key: "notifications.connectionRestartStopFailed",
				},
				{
					name: "connection_restarted",
					type: "info",
					duration: 10,
					persistent: false,
					key: "notifications.connectionRestartedNewAddress",
				},
				{
					name: "connection_restarted",
					type: "info",
					duration: 10,
					persistent: false,
					key: "notifications.streamReconnected",
				},
			]);
			clearRestartFailureNotice();
			expect(remove).toHaveBeenCalledWith(CONNECTION_RESTART_FAILED);
		} finally {
			broadcast.mockRestore();
			remove.mockRestore();
		}
	});

	test("production wiring: the claimed Stop for reconfigure, then Start from the given origin", async () => {
		const owner = await import("./stream-session-orchestrator.ts");
		const { spyOn } = await import("bun:test");
		const { connectionRestartDeps } = await import("./connection-restart.ts");
		const claim = () => false;
		const stop = spyOn(owner, "stopForProfileRestart").mockReturnValue({
			stopped: Promise.resolve({ result: "stopped" }),
			current: claim,
			retire: () => {},
		});
		const start = spyOn(owner, "startStreamSession").mockResolvedValue({
			result: "started",
			attemptId: "a",
		});
		try {
			const tap = await connectionRestartDeps("ui");
			const tapStop = tap.stop();
			expect(await tapStop.stopped).toEqual({ result: "stopped" });
			// The restart holds the same claim a profile push takes.
			expect(tapStop.current).toBe(claim);
			expect(stop).toHaveBeenCalledTimes(1);
			await tap.start(() => true);
			expect(start.mock.calls[0]?.[0].origin).toBe("ui");
			// The device's own restart is not the operator's: its own origin, which
			// waits for the modem replay barrier instead of being refused.
			const auto = await connectionRestartDeps("link-recovery");
			await auto.start(() => true);
			expect(start.mock.calls[1]?.[0].origin).toBe("link-recovery");
			// The restart and the reconnect window explain a failed Start themselves.
			expect(start.mock.calls[0]?.[0].quietTerminalFailure).toBe(true);
			expect(start.mock.calls[1]?.[0].quietTerminalFailure).toBe(true);
			const { INTERNAL_LAUNCH_ORIGINS } = await import(
				"./stream-session-contract.ts"
			);
			expect(INTERNAL_LAUNCH_ORIGINS.has("link-recovery")).toBe(true);
			expect(INTERNAL_LAUNCH_ORIGINS.has("ui")).toBe(false);
		} finally {
			stop.mockRestore();
			start.mockRestore();
		}
	});

	test("production wiring: only the device's own restart, on its own Stop, may recover a wedge", async () => {
		const owner = await import("./stream-session-orchestrator.ts");
		const { spyOn } = await import("bun:test");
		const { connectionRestartDeps } = await import("./connection-restart.ts");
		const recoverWedge = async () => true;
		const restart = {
			stopped: Promise.resolve({ result: "stopped" as const }),
			current: () => false,
			retire: () => {},
			recoverWedge,
		};
		const stop = spyOn(owner, "stopForProfileRestart").mockReturnValue(restart);
		try {
			const auto = await connectionRestartDeps("link-recovery");
			expect(auto.stop().recoverWedge).toBe(recoverWedge);
			const tap = await connectionRestartDeps("ui");
			expect(tap.stop().recoverWedge).toBeUndefined();
			// A joined grant is its opener's: neither its release nor its recovery.
			stop.mockReturnValue({ ...restart, joined: true });
			const joined = auto.stop();
			expect(joined.recoverWedge).toBeUndefined();
			expect(joined.retire).toBeUndefined();
		} finally {
			stop.mockRestore();
		}
	});

	test("production wiring: an idle or unconfirmed answer grants no restart", async () => {
		const owner = await import("./stream-session-orchestrator.ts");
		const { spyOn } = await import("bun:test");
		const { connectionRestartDeps } = await import("./connection-restart.ts");
		const stop = spyOn(owner, "stopForProfileRestart");
		try {
			const deps = await connectionRestartDeps("ui");
			for (const answer of [undefined, "unconfirmed"] as const) {
				stop.mockReturnValue(answer);
				const restart = deps.stop();
				expect(await restart.stopped).toEqual({
					result: answer ?? "idle",
				});
				expect(restart.current()).toBe(false);
			}
		} finally {
			stop.mockRestore();
		}
	});

	test("production wiring: a restart may begin while the session streams, changes its config or after a failed Stop, not while it reconciles", async () => {
		const owner = await import("./stream-session-orchestrator.ts");
		const { spyOn } = await import("bun:test");
		const { connectionRestartDeps } = await import("./connection-restart.ts");
		let state = "streaming";
		const snapshot = spyOn(
			owner,
			"getStreamSessionSnapshot",
		).mockImplementation(
			() =>
				({ state, generation: 3 }) as ReturnType<
					typeof owner.getStreamSessionSnapshot
				>,
		);
		try {
			const deps = await connectionRestartDeps("link-recovery");
			const seen: Record<string, boolean> = {};
			for (const next of [
				"streaming",
				"reconfiguring",
				"reconciling",
				"stop_failed",
				"starting",
				"stopping",
				"idle",
			]) {
				state = next;
				seen[next] = deps.restartable();
			}
			expect(seen).toEqual({
				streaming: true,
				reconfiguring: true,
				reconciling: false,
				stop_failed: true,
				starting: false,
				stopping: false,
				idle: false,
			});
		} finally {
			snapshot.mockRestore();
		}
	});

	test("production wiring: a Start the engine cancelled after the launch deadline is a cancellation", async () => {
		const owner = await import("./stream-session-orchestrator.ts");
		const { spyOn } = await import("bun:test");
		const { restartStart } = await import("./connection-restart.ts");
		const start = spyOn(owner, "startStreamSession").mockImplementation(
			async (request) => {
				request.onEngineCancelled?.();
				return {
					result: "failed",
					attemptId: "a",
					failure: {
						attemptId: "a",
						phase: "connect",
						class: "start_timeout",
						code: "start_attempt_deadline",
						retriable: false,
					},
				};
			},
		);
		try {
			// The restart and the reconnect window retry nothing after it.
			expect(await restartStart(() => true, "link-recovery")).toEqual({
				result: "cancelled",
			});
		} finally {
			start.mockRestore();
		}
	});

	test("production wiring: a Stop that lands while the Start loads its modules is not overtaken", async () => {
		const owner = await import("./stream-session-orchestrator.ts");
		const { spyOn } = await import("bun:test");
		const { restartStart } = await import("./connection-restart.ts");
		const start = spyOn(owner, "startStreamSession").mockResolvedValue({
			result: "started",
			attemptId: "a",
		});
		try {
			let wanted = true;
			const pending = restartStart(() => wanted, "link-recovery");
			// The operator's Stop, before the imports have resolved.
			wanted = false;
			expect(await pending).toEqual({ result: "cancelled" });
			expect(start).not.toHaveBeenCalled();
			// Still wanted after the imports: the supervisor takes it at once.
			expect((await restartStart(() => true, "link-recovery")).result).toBe(
				"started",
			);
			expect(start).toHaveBeenCalledTimes(1);
		} finally {
			start.mockRestore();
		}
	});
});

describe("restart connection tap while the session reconciles", () => {
	test("is refused without spending the offer, which works once the session settles", async () => {
		let settled = false;
		const f = fixture({ restartable: () => settled });
		f.notice.offer(9, { count: 1 });
		expect(requestConnectionRestart("tok", f.deps).output).toEqual({
			success: false,
			result: "refused",
			error: "offer_not_current",
		});
		settled = true;
		expect(await requestConnectionRestart("tok", f.deps).done).toBe("started");
	});
});

describe("automatic restart when nothing else carries the stream", () => {
	function auto() {
		let clock = 0;
		return {
			restarts: createAutoRestart(() => clock, 300_000),
			advance: (ms: number) => {
				clock += ms;
			},
		};
	}

	test("restarts the whole session once and announces it after Start", async () => {
		const f = fixture();
		const a = auto();
		const request = a.restarts.request(9, f.deps);
		expect(request.result).toBe("restarting");
		expect(await request.done).toBe("started");
		// Marked as restarting from before Stop until after Start, and announced
		// only once the new session runs.
		expect(f.calls).toEqual([
			"restarting",
			"stop",
			"start",
			"restarted",
			"announce:new_address",
		]);
	});

	/** A Stop that ended in `stop_timeout`, and the wedge recovery on its claim. */
	function wedged(
		calls: string[],
		recovered: boolean,
		reason = "stop_timeout",
	): ConnectionRestartDeps["stop"] {
		return () => {
			let claim = false;
			return {
				stopped: Promise.resolve({ result: "stop_failed", reason }),
				current: () => claim,
				recoverWedge: async () => {
					calls.push("recover");
					claim = recovered;
					if (recovered) calls.push("recovered");
					return recovered;
				},
			};
		};
	}

	test("a Stop that wedged the engine is recovered, then the restart starts the stream", async () => {
		const calls: string[] = [];
		const f = fixture({
			stop: wedged(calls, true),
			start: async () => {
				calls.push("start");
				return { result: "started" };
			},
			announce: (kind) => calls.push(`announce:${kind}`),
			announceFailure: (failed) => calls.push(`failed:${failed}`),
		});
		const a = auto();
		const request = a.restarts.request(9, f.deps);
		expect(await request.done).toBe("started");
		expect(calls).toEqual([
			"recover",
			"recovered",
			"start",
			"announce:new_address",
		]);
	});

	test("a wedge the recovery declines still fails the Stop", async () => {
		const calls: string[] = [];
		const f = fixture({ stop: wedged(calls, false) });
		const a = auto();
		expect(await a.restarts.request(9, f.deps).done).toBe("stop_failed");
		expect(calls).toEqual(["recover"]);
		expect(f.calls).toEqual(["restarting", "restarted", "failed:stop"]);
	});

	test("only a Stop that timed out is a wedge to recover", async () => {
		const calls: string[] = [];
		const f = fixture({
			stop: wedged(calls, true, "sender_ownership_unproven"),
		});
		const a = auto();
		expect(await a.restarts.request(9, f.deps).done).toBe("stop_failed");
		expect(calls).toEqual([]);
	});

	test("an operator Stop during the wedge recovery wins: no Start", async () => {
		const calls: string[] = [];
		const f = fixture({
			start: async () => {
				calls.push("start");
				return { result: "started" };
			},
		});
		const recover = wedged(calls, true);
		f.deps = {
			...f.deps,
			stop: () => {
				const stop = recover();
				return {
					...stop,
					recoverWedge: async () => {
						f.operatorStops();
						return (await stop.recoverWedge?.()) === true;
					},
				};
			},
		};
		const a = auto();
		expect(await a.restarts.request(9, f.deps).done).toBe("cancelled");
		expect(calls).toEqual(["recover", "recovered"]);
	});

	test("a tap never recovers a wedge", async () => {
		const calls: string[] = [];
		const f = fixture({ stop: wedged(calls, true) });
		f.notice.offer(9, { count: 1 });
		expect(await requestConnectionRestart("tok", f.deps).done).toBe(
			"stop_failed",
		);
		expect(calls).toEqual([]);
	});

	test("cannot repeat within the cooldown, and can after it", async () => {
		const f = fixture();
		const a = auto();
		await a.restarts.request(9, f.deps).done;
		a.advance(299_999);
		expect(a.restarts.request(9, f.deps).result).toBe("held");
		a.advance(1);
		expect(a.restarts.request(9, f.deps).result).toBe("restarting");
	});

	test("after every link was lost the cooldown neither holds the restart nor starts from it", async () => {
		const f = fixture();
		const a = auto();
		await a.restarts.request(9, f.deps).done;
		a.advance(60_000);
		// Inside the stale-address cooldown, a total loss still restarts, and says
		// the stream reconnected rather than that it took a new address.
		const lost = a.restarts.request(9, f.deps, { totalLoss: true });
		expect(lost.result).toBe("restarting");
		await lost.done;
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		// A total-loss restart whose Start fails says so to the window.
		const failing = fixture({ start: async () => ({ result: "failed" }) });
		await a.restarts.request(9, failing.deps, { totalLoss: true }).done;
		expect(failing.calls).toContain("reconnect:total-loss");
		// The stale-address cooldown still counts from the stale-address restart.
		a.advance(239_999);
		expect(a.restarts.request(9, f.deps).result).toBe("held");
		a.advance(1);
		expect(a.restarts.request(9, f.deps).result).toBe("restarting");
	});

	test("a restart for a returning camera skips the cooldown, says reconnected, and hands a failed Start to the window", async () => {
		const f = fixture();
		const a = auto();
		await a.restarts.request(9, f.deps).done;
		a.advance(60_000);
		const back = a.restarts.request(9, f.deps, { inputReturned: true });
		expect(back.result).toBe("restarting");
		await back.done;
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		const failing = fixture({ start: async () => ({ result: "failed" }) });
		await a.restarts.request(9, failing.deps, { inputReturned: true }).done;
		expect(failing.calls).toContain("reconnect:input-returned");
		// The stale-address cooldown is untouched by it.
		a.advance(239_999);
		expect(a.restarts.request(9, f.deps).result).toBe("held");
		a.advance(1);
		expect(a.restarts.request(9, f.deps).result).toBe("restarting");
	});

	test("a stop for the empty input stops, starts nothing, and hands the session to the window", async () => {
		const f = fixture();
		const a = auto();
		await a.restarts.request(9, f.deps).done;
		a.advance(60_000);
		f.calls.length = 0;
		// Inside the stale-address cooldown too.
		const lost = a.restarts.request(9, f.deps, { inputLost: true });
		expect(lost.result).toBe("restarting");
		expect(await lost.done).toBe("waiting_for_input");
		// The window opens before the restarting status drops, and nothing says
		// the stream reconnected or that the restart failed.
		expect(f.calls).toEqual([
			"restarting",
			"stop",
			"reconnect:input-lost",
			"restarted",
		]);
		// The stale-address cooldown is untouched by it.
		a.advance(239_999);
		expect(a.restarts.request(9, f.deps).result).toBe("held");
		a.advance(1);
		expect(a.restarts.request(9, f.deps).result).toBe("restarting");
	});

	test("an operator Stop during a stop for the empty input opens no window", async () => {
		const f = fixture({
			stop: claimed(async () => {
				f.operatorStops();
				return { result: "stopped" };
			}),
		});
		const a = auto();
		const lost = a.restarts.request(9, f.deps, { inputLost: true });
		expect(await lost.done).toBe("cancelled");
		expect(f.calls).toEqual(["restarting", "restarted"]);
	});

	test("a stop for the empty input that does not stop the session says so", async () => {
		const f = fixture({ stop: claimed(async () => ({ result: "failed" })) });
		const a = auto();
		const lost = a.restarts.request(9, f.deps, { inputLost: true });
		expect(await lost.done).toBe("stop_failed");
		expect(f.calls).toEqual(["restarting", "restarted", "failed:stop"]);
	});

	test("a total-loss restart still runs one at a time", async () => {
		const release = Promise.withResolvers<{ result: string }>();
		const f = fixture({ start: () => release.promise });
		const a = auto();
		const first = a.restarts.request(9, f.deps, { totalLoss: true });
		expect(a.restarts.request(9, f.deps, { totalLoss: true }).result).toBe(
			"held",
		);
		release.resolve({ result: "started" });
		await first.done;
	});

	test("one restart at a time", async () => {
		const release = Promise.withResolvers<{ result: string }>();
		const f = fixture({ start: () => release.promise });
		const a = createAutoRestart(() => 0, 0);
		const first = a.request(9, f.deps);
		expect(a.request(9, f.deps).result).toBe("held");
		release.resolve({ result: "started" });
		await first.done;
		expect(f.calls.filter((call) => call === "stop")).toHaveLength(1);
	});

	test("never for a session that is no longer the running one", async () => {
		const f = fixture();
		f.setGeneration(10);
		expect(auto().restarts.request(9, f.deps).result).toBe("not_current");
		const idle = fixture({ isStreaming: () => false });
		expect(auto().restarts.request(9, idle.deps).result).toBe("not_current");
		expect([...f.calls, ...idle.calls]).toEqual([]);
	});

	test("hands the stream to the reconnect window, and announces nothing, when the new session did not start", async () => {
		const f = fixture({ start: async () => ({ result: "failed" }) });
		expect(await auto().restarts.request(9, f.deps).done).toBe("failed");
		expect(f.calls.some((call) => call.startsWith("announce"))).toBe(false);
		expect(f.calls).toEqual(["restarting", "stop", "reconnect", "restarted"]);
	});

	test("an operator Stop during a failing Start opens no reconnect window", async () => {
		const f = fixture();
		f.deps = {
			...f.deps,
			start: async () => {
				f.operatorStops();
				return { result: "failed" };
			},
		};
		await auto().restarts.request(9, f.deps).done;
		expect(f.calls).toContain("reconnect:unwanted");
	});

	test("an operator Stop during it wins, and nothing is announced", async () => {
		const f = fixture();
		f.deps = {
			...f.deps,
			stop: claimed(async () => {
				f.calls.push("stop");
				f.operatorStops();
				return { result: "stopped" };
			}),
		};
		expect(await auto().restarts.request(9, f.deps).done).toBe("cancelled");
		expect(f.calls).toEqual(["restarting", "stop", "restarted"]);
	});

	test("stands down when another Stop settled the session: no Start, no window, no notice", async () => {
		const f = fixture({
			stop: () => {
				f.calls.push("stop");
				return {
					stopped: Promise.resolve({ result: "stopped" }),
					current: () => false,
				};
			},
		});
		expect(await auto().restarts.request(9, f.deps).done).toBe("stood_down");
		// The marker stays for whoever owns the session now.
		expect(f.calls).toEqual(["restarting", "stop", "restarted"]);
	});

	test("a stop for the empty input that did not settle the session opens no window", async () => {
		const f = fixture({
			stop: () => ({
				stopped: Promise.resolve({ result: "stopped" }),
				current: () => false,
			}),
		});
		const lost = auto().restarts.request(9, f.deps, { inputLost: true });
		expect(await lost.done).toBe("stood_down");
		expect(f.calls).toEqual(["restarting", "restarted"]);
	});

	test("a claim lost before the Start was admitted stands down and keeps the marker", async () => {
		let claimed = true;
		const f = fixture({
			stop: () => ({
				stopped: Promise.resolve({ result: "stopped" }),
				current: () => claimed,
			}),
			start: async (stillWanted) => {
				f.calls.push(`wanted:${stillWanted()}`);
				claimed = false;
				f.calls.push(`wanted:${stillWanted()}`);
				return { result: "cancelled" };
			},
		});
		expect(await auto().restarts.request(9, f.deps).done).toBe("stood_down");
		expect(f.calls).toEqual([
			"restarting",
			"wanted:true",
			"wanted:false",
			"restarted",
		]);
	});

	test("an operator Stop that lands with the claim lost still spends the marker", async () => {
		let claimed = true;
		const f = fixture({
			stop: () => ({
				stopped: Promise.resolve({ result: "stopped" }),
				current: () => claimed,
			}),
			start: async (stillWanted) => {
				claimed = false;
				f.operatorStops();
				f.calls.push(`wanted:${stillWanted()}`);
				return { result: "cancelled" };
			},
		});
		expect(await auto().restarts.request(9, f.deps).done).toBe("cancelled");
		expect(f.calls).toEqual([
			"restarting",
			"wanted:false",
			"spend-restoration",
			"restarted",
		]);
	});

	test("held while the session reconciles, and goes ahead when asked again once it settled", async () => {
		let settled = false;
		const f = fixture({ restartable: () => settled });
		const a = auto();
		const held = a.restarts.request(9, f.deps, { inputLost: true });
		expect(held.result).toBe("held");
		expect(await held.done).toBe("held");
		expect(f.calls).toEqual([]);
		settled = true;
		const request = a.restarts.request(9, f.deps, { inputLost: true });
		expect(request.result).toBe("restarting");
		expect(await request.done).toBe("waiting_for_input");
		expect(f.calls).toEqual([
			"restarting",
			"stop",
			"reconnect:input-lost",
			"restarted",
		]);
	});
});

describe("the restarting status", () => {
	test("is up from before Stop until Start has returned, once for overlapping restarts", async () => {
		const {
			beginConnectionRestart,
			isConnectionRestarting,
			resetConnectionRestartingForTest,
		} = await import("./connection-restarting.ts");
		resetConnectionRestartingForTest();
		const published: boolean[] = [];
		const publish = (on: boolean) => published.push(on);
		const tap = beginConnectionRestart(publish);
		const auto = beginConnectionRestart(publish);
		expect(isConnectionRestarting()).toBe(true);
		tap();
		tap();
		expect(isConnectionRestarting()).toBe(true);
		auto();
		expect(isConnectionRestarting()).toBe(false);
		expect(published).toEqual([true, false]);
	});

	test("drops even when the restart throws", async () => {
		let up = false;
		const f = fixture({
			beginRestart: () => {
				up = true;
				return () => {
					up = false;
				};
			},
			stop: claimed(async () => {
				expect(up).toBe(true);
				throw new Error("engine gone");
			}),
		});
		f.notice.offer(9, { count: 1 });
		expect(await requestConnectionRestart("tok", f.deps).done).toBe("failed");
		expect(up).toBe(false);
	});
});

describe("network input recovery across a reconcile", () => {
	test.each(["empty", "returned"] as const)(
		"the stop or restart a reconcile held is asked again once it settled (%s)",
		async (input) => {
			let now = 100_000;
			let frames = true;
			let reconciling = true;
			let publisher: IngestPublisher = {
				present: true,
				protocol: "rtmp",
				since: now,
			};
			const results: string[] = [];
			const f = fixture({ restartable: () => !reconciling });
			const restarts = createAutoRestart(() => now);
			const request =
				(options: { inputLost: true } | { inputReturned: true }) =>
				(generation: number) => {
					const asked = restarts.request(generation, f.deps, options);
					results.push(asked.result);
					return asked.result;
				};
			const recovery = createNetworkInputRecovery({
				now: () => now,
				wall: () => now,
				runningInput: () => "rtmp",
				onAirLeg: () => "network",
				isStreaming: f.deps.isStreaming,
				generation: f.deps.generation,
				framesAdvancing: () => frames,
				automatic: () => true,
				savedIsRunning: () => true,
				windowInput: () => undefined,
				watch: {
					poll: async () => {},
					publisher: () => publisher,
					forget: () => {},
				},
				restart: request({ inputReturned: true }),
				stop: request({ inputLost: true }),
				inputReturned: () => "ignored",
				cameraAway: () => {},
				windowChanged: () => {},
				log: () => {},
			});
			await recovery.tick();
			now += 1_000;
			frames = false;
			publisher =
				input === "empty"
					? { present: false }
					: { present: true, protocol: "rtmp", since: now };
			await recovery.tick();
			now +=
				input === "empty"
					? GONE_CONFIRM_MS
					: Math.max(STALL_CONFIRM_MS, RETURN_GRACE_MS);
			await recovery.tick();
			expect(results).toEqual(["held"]);
			expect(f.calls).toEqual([]);

			reconciling = false;
			now += 1_000;
			await recovery.tick();
			expect(results).toEqual(["held", "restarting"]);
			expect(f.calls).toContain("stop");
		},
	);
});
