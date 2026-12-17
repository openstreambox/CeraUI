import { describe, expect, test } from "bun:test";
import {
	type CerastreamClient,
	CerastreamRpcError,
} from "@ceralive/cerastream";

import {
	CerastreamBackend,
	confirmedNoSession,
	type EngineSessionReply,
} from "../modules/streaming/cerastream-backend.ts";
import { ENGINE_RESTART_MARGIN_MS } from "../modules/streaming/engine-unit-state.ts";
import {
	createWedgeRecovery,
	probeWedgedEngine,
} from "../modules/streaming/engine-wedge-recovery.ts";
import {
	WEDGE_RELEASED_LATE,
	WEDGE_RELEASED_SENDER_REMAINS,
} from "../modules/streaming/stream-session-orchestrator.ts";

const startedAtMs = 1_795_986_612_000;
const admittedAtMs = startedAtMs + 60_000;
const engine = { invocation: "a".repeat(32), mainPid: 2164213, startedAtMs };

function io(
	reply: "none" | "session" | "no-report" | "no-reply" | Error,
	engines: Array<typeof engine | undefined | Error> = [engine, engine],
) {
	const steps: string[] = [];
	return {
		steps,
		io: {
			running: async () => {
				steps.push("running");
				const next = engines.shift();
				if (next instanceof Error) throw next;
				return next;
			},
			ask: async () => {
				steps.push("ask");
				if (reply instanceof Error) throw reply;
				return reply;
			},
		},
	};
}

test.each([
	["the engine still reports the session", "session", "wedged"],
	["the engine does not answer", "no-reply", "wedged"],
	["the engine reports no session: the Stop settled late", "none", "released"],
	["the engine answers without a report", "no-report", "unknown"],
] as const)("%s", async (_label, reply, verdict) => {
	const probe = io(reply);
	expect(await probeWedgedEngine(admittedAtMs, probe.io)).toBe(verdict);
	expect(probe.steps).toEqual(["running", "ask", "running"]);
});

test("a question that fails counts as no answer", async () => {
	const probe = io(new Error("connect timeout"));
	expect(await probeWedgedEngine(admittedAtMs, probe.io)).toBe("wedged");
});

test("an engine restart already in flight, or done since the Stop, is not raced", async () => {
	// No running main process: systemd or the watchdog is restarting it.
	const stopping = io("session", [undefined]);
	expect(await probeWedgedEngine(admittedAtMs, stopping.io)).toBe("replaced");
	expect(stopping.steps).toEqual(["running"]);
	// The process running now started after the Stop was admitted.
	const fresh = io("session", [
		{ ...engine, startedAtMs: admittedAtMs - ENGINE_RESTART_MARGIN_MS },
	]);
	expect(await probeWedgedEngine(admittedAtMs, fresh.io)).toBe("replaced");
	// It was replaced while the question was out.
	const replaced = io("no-reply", [
		engine,
		{
			...engine,
			invocation: "b".repeat(32),
			startedAtMs: admittedAtMs + 5_000,
		},
	]);
	expect(await probeWedgedEngine(admittedAtMs, replaced.io)).toBe("replaced");
	const gone = io("no-reply", [engine, undefined]);
	expect(await probeWedgedEngine(admittedAtMs, gone.io)).toBe("replaced");
});

test("an unreadable unit proves nothing", async () => {
	const probe = io("session", [new Error("systemctl failed")]);
	expect(await probeWedgedEngine(admittedAtMs, probe.io)).toBe("unknown");
	expect(probe.steps).toEqual(["running"]);
});

describe("one wedge, one probed engine", () => {
	const wedgedStop = (current = () => true) => ({ admittedAtMs, current });
	function recoveryWith(reply: "session" | "no-reply") {
		let late: ((reply: EngineSessionReply) => void) | undefined;
		const restarts: Array<{ engine: typeof engine; current: boolean }> = [];
		const recovery = createWedgeRecovery({
			running: async () => engine,
			ask: async (onLateReply) => {
				late = onLateReply;
				return reply;
			},
			restart: async (target, current) => {
				restarts.push({ engine: target, current: current() });
				if (!current()) throw new Error("engine_restart_withdrawn");
			},
			senderCleared: () => true,
		});
		return { recovery, restarts, late: (r: EngineSessionReply) => late?.(r) };
	}

	test("the restart ends the engine the probe found wedged, and only that one", async () => {
		const { recovery, restarts } = recoveryWith("session");
		const stop = wedgedStop();
		expect(await recovery.probe(stop)).toBe("wedged");
		await recovery.restart(stop);
		expect(restarts).toEqual([{ engine, current: true }]);
		// One restart per probe: a second call has no wedged engine to end.
		await expect(recovery.restart(stop)).rejects.toThrow(
			"engine_restart_unconfirmed",
		);
		await expect(recovery.restart(wedgedStop())).rejects.toThrow(
			"engine_restart_unconfirmed",
		);
	});

	test("a release reported after the probe timed out vetoes the restart, and says so", async () => {
		const { recovery, restarts, late } = recoveryWith("no-reply");
		const stop = wedgedStop();
		expect(await recovery.probe(stop)).toBe("wedged");
		late("none");
		await expect(recovery.restart(stop)).rejects.toThrow(WEDGE_RELEASED_LATE);
		expect(restarts).toEqual([{ engine, current: false }]);
	});

	test("the probe proves no release while a sender is left", async () => {
		let cleared = false;
		const recovery = createWedgeRecovery({
			running: async () => engine,
			ask: async () => "none",
			restart: async () => {},
			senderCleared: () => cleared,
		});
		expect(await recovery.probe(wedgedStop())).toBe("sender_remains");
		cleared = true;
		expect(await recovery.probe(wedgedStop())).toBe("released");
	});

	test("a late release proves nothing while a sender is left", async () => {
		let late: ((reply: EngineSessionReply) => void) | undefined;
		let cleared = true;
		let ended = 0;
		const recovery = createWedgeRecovery({
			running: async () => engine,
			ask: async (onLateReply) => {
				late = onLateReply;
				return "no-reply";
			},
			restart: async (_target, current) => {
				// Both arrive while the restart reads the unit.
				late?.("none");
				cleared = false;
				if (!current()) throw new Error("engine_restart_withdrawn");
				ended++;
			},
			senderCleared: () => cleared,
		});
		const stop = wedgedStop();
		expect(await recovery.probe(stop)).toBe("wedged");
		await expect(recovery.restart(stop)).rejects.toThrow(
			WEDGE_RELEASED_SENDER_REMAINS,
		);
		expect(ended).toBe(0);
	});

	test("a release reported after the engine was ended does not call the restart off", async () => {
		let late: ((reply: EngineSessionReply) => void) | undefined;
		const recovery = createWedgeRecovery({
			running: async () => engine,
			ask: async (onLateReply) => {
				late = onLateReply;
				return "no-reply";
			},
			restart: async (_target, current) => {
				if (!current()) throw new Error("engine_restart_withdrawn");
				// The engine is ended; its last answer comes in while the unit restarts.
				late?.("none");
				throw new Error("engine_restart_unconfirmed");
			},
			senderCleared: () => true,
		});
		const stop = wedgedStop();
		expect(await recovery.probe(stop)).toBe("wedged");
		await expect(recovery.restart(stop)).rejects.toThrow(
			"engine_restart_unconfirmed",
		);
	});

	test("a late answer that still shows the session leaves the restart to go ahead", async () => {
		const { recovery, restarts, late } = recoveryWith("no-reply");
		const stop = wedgedStop();
		expect(await recovery.probe(stop)).toBe("wedged");
		late("session");
		await recovery.restart(stop);
		expect(restarts).toEqual([{ engine, current: true }]);
	});

	test.each([
		["before the restart leaves the engine alone", [false], 0],
		["after the restart leaves the Stop unproved", [true, false], 1],
	] as const)("a sender found %s", async (_label, answers, expected) => {
		const cleared = [...answers];
		let restarts = 0;
		const recovery = createWedgeRecovery({
			running: async () => engine,
			ask: async () => "session",
			restart: async () => {
				restarts++;
			},
			senderCleared: () => cleared.shift() ?? true,
		});
		const stop = wedgedStop();
		expect(await recovery.probe(stop)).toBe("wedged");
		await expect(recovery.restart(stop)).rejects.toThrow(
			"sender_ownership_unproven",
		);
		expect(restarts).toBe(expected);
	});

	test("the question reads the wedged Stop's own current check", async () => {
		let current = true;
		const asked: boolean[] = [];
		const recovery = createWedgeRecovery({
			running: async () => engine,
			ask: async (_onLateReply, stillCurrent) => {
				asked.push(stillCurrent());
				current = false;
				asked.push(stillCurrent());
				return "no-report";
			},
			restart: async () => {},
			senderCleared: () => true,
		});
		expect(await recovery.probe(wedgedStop(() => current))).toBe("unknown");
		expect(asked).toEqual([true, false]);
	});

	test("a Stop no longer current withdraws the restart", async () => {
		let current = true;
		const { recovery, restarts } = recoveryWith("session");
		const stop = wedgedStop(() => current);
		expect(await recovery.probe(stop)).toBe("wedged");
		current = false;
		await expect(recovery.restart(stop)).rejects.toThrow(
			"engine_restart_withdrawn",
		);
		expect(restarts).toEqual([{ engine, current: false }]);
	});
});

describe("asking a possibly wedged engine once", () => {
	function backendWith(connect: () => Promise<CerastreamClient>): {
		backend: CerastreamBackend;
		expire: () => void;
	} {
		let fire: (() => void) | undefined;
		const backend = new CerastreamBackend({
			connect,
			scheduleTimeout: (callback) => {
				fire = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			},
			cancelTimeout: () => {},
		});
		return { backend, expire: () => fire?.() };
	}
	const settle = async () => {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	};

	test("a client that connects after the bound is closed without a question", async () => {
		const connected = Promise.withResolvers<CerastreamClient>();
		let asked = 0;
		let closed = 0;
		const client = {
			listSwitchTargets: async () => {
				asked += 1;
				return { switch_targets: [] };
			},
			close: async () => {
				closed += 1;
			},
		} as unknown as CerastreamClient;
		const { backend, expire } = backendWith(() => connected.promise);
		const late: EngineSessionReply[] = [];
		const reply = backend.askEngineSessionOnce(2_000, (r) => late.push(r));
		expire();
		expect(await reply).toBe("no-reply");
		connected.resolve(client);
		await settle();
		expect(asked).toBe(0);
		expect(closed).toBe(1);
		expect(late).toEqual([]);
	});

	test("an empty snapshot that comes after the bound sends no Stop and proves nothing", async () => {
		const answer = Promise.withResolvers<{ switch_targets: [] }>();
		let closed = 0;
		const stops: unknown[] = [];
		const client = {
			listSwitchTargets: () => answer.promise,
			stop: async (params: unknown) => {
				stops.push(params);
				return { state: "idle" };
			},
			close: async () => {
				closed += 1;
			},
		} as unknown as CerastreamClient;
		const { backend, expire } = backendWith(async () => client);
		const late: EngineSessionReply[] = [];
		const reply = backend.askEngineSessionOnce(2_000, (r) => late.push(r));
		await settle();
		expire();
		expect(await reply).toBe("no-reply");
		// By now a successor may run: a no-target Stop would end it.
		answer.resolve({ switch_targets: [] });
		await settle();
		expect(stops).toEqual([]);
		expect(late).toEqual([]);
		expect(closed).toBe(1);
	});

	test("a reported session that comes after the bound still reaches the caller", async () => {
		const answer = Promise.withResolvers<{
			session_id: string;
			switch_targets: [];
		}>();
		const client = {
			listSwitchTargets: () => answer.promise,
			close: async () => {},
		} as unknown as CerastreamClient;
		const { backend, expire } = backendWith(async () => client);
		const late: EngineSessionReply[] = [];
		const reply = backend.askEngineSessionOnce(2_000, (r) => late.push(r));
		await settle();
		expire();
		expect(await reply).toBe("no-reply");
		answer.resolve({ session_id: "s1", switch_targets: [] });
		await settle();
		expect(late).toEqual(["session"]);
	});

	test("an empty snapshot for a Stop that is no longer current sends no Stop", async () => {
		const answer = Promise.withResolvers<{ switch_targets: [] }>();
		const stops: unknown[] = [];
		const client = {
			listSwitchTargets: () => answer.promise,
			stop: async (params: unknown) => {
				stops.push(params);
				return { state: "idle" };
			},
			close: async () => {},
		} as unknown as CerastreamClient;
		const { backend } = backendWith(async () => client);
		let current = true;
		const reply = backend.askEngineSessionOnce(2_000, undefined, () => current);
		await settle();
		// An operator Stop or Start took over while the snapshot was out.
		current = false;
		answer.resolve({ switch_targets: [] });
		expect(await reply).toBe("no-report");
		expect(stops).toEqual([]);
	});

	// A legacy engine wedged in its pipeline drain answers the snapshot at once
	// with no session, and never answers a Stop.
	function engineWith(stop: () => Promise<unknown>, session = false) {
		const asked: string[] = [];
		const client = {
			listSwitchTargets: async () => {
				asked.push("list-switch-targets");
				return session
					? { session_id: "s1", switch_targets: [] }
					: { switch_targets: [] };
			},
			stop: (params: unknown) => {
				asked.push(`stop ${JSON.stringify(params)}`);
				return stop();
			},
			close: async () => {},
		} as unknown as CerastreamClient;
		return { client, asked };
	}

	test("no session is confirmed by a no-target Stop the engine answers", async () => {
		const { client, asked } = engineWith(async () => ({ state: "idle" }));
		const { backend } = backendWith(async () => client);
		expect(await backend.askEngineSessionOnce(2_000)).toBe("none");
		expect(asked).toEqual(["list-switch-targets", "stop {}"]);
	});

	test("an error reply to that Stop still comes from an engine that is not wedged", async () => {
		const { client } = engineWith(async () => {
			throw new CerastreamRpcError(-32000, "not streaming", undefined, 2);
		});
		const { backend } = backendWith(async () => client);
		expect(await backend.askEngineSessionOnce(2_000)).toBe("none");
	});

	test("no session but no answer to the Stop is the wedge; a late answer still reaches the caller", async () => {
		const stopped = Promise.withResolvers<unknown>();
		const { client, asked } = engineWith(() => stopped.promise);
		const { backend, expire } = backendWith(async () => client);
		const late: EngineSessionReply[] = [];
		const reply = backend.askEngineSessionOnce(2_000, (r) => late.push(r));
		await settle();
		expect(asked).toEqual(["list-switch-targets", "stop {}"]);
		expire();
		expect(await reply).toBe("no-reply");
		stopped.resolve({ state: "idle" });
		await settle();
		expect(late).toEqual(["none"]);
	});

	test("a reported session is answered without a Stop", async () => {
		const { client, asked } = engineWith(async () => ({ state: "idle" }), true);
		const { backend } = backendWith(async () => client);
		expect(await backend.askEngineSessionOnce(2_000)).toBe("session");
		expect(asked).toEqual(["list-switch-targets"]);
	});
});

describe("confirming an empty snapshot in a handback check", () => {
	function client(snapshot: Promise<{ switch_targets: [] }>) {
		const stops: unknown[] = [];
		return {
			stops,
			client: {
				listSwitchTargets: () => snapshot,
				stop: async (params: unknown) => {
					stops.push(params);
					return { state: "idle" };
				},
			} as unknown as CerastreamClient,
		};
	}

	test("an empty snapshot is confirmed by a no-target Stop while the check still asks", async () => {
		const engine = client(Promise.resolve({ switch_targets: [] }));
		expect(
			await confirmedNoSession(
				engine.client,
				() => true,
				async (c) => {
					await c.stop({});
					return true;
				},
			),
		).toBe(true);
		expect(engine.stops).toEqual([{}]);
	});

	test("an empty snapshot that arrives after the check gave up sends no Stop", async () => {
		const snapshot = Promise.withResolvers<{ switch_targets: [] }>();
		const engine = client(snapshot.promise);
		let asking = true;
		const shown = confirmedNoSession(
			engine.client,
			() => asking,
			async (c) => {
				await c.stop({});
				return true;
			},
		);
		// The check's bound passed, or it moved to another connection.
		asking = false;
		snapshot.resolve({ switch_targets: [] });
		expect(await shown).toBe(false);
		expect(engine.stops).toEqual([]);
	});
});
