import { expect, test } from "bun:test";

import { ENGINE_RESTART_MARGIN_MS } from "../modules/streaming/engine-unit-state.ts";
import { probeWedgedEngine } from "../modules/streaming/engine-wedge-recovery.ts";

const startedAtMs = 1_795_986_612_000;
const admittedAtMs = startedAtMs + 60_000;
const engine = { invocation: "a".repeat(32), startedAtMs };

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
		{ invocation: "b".repeat(32), startedAtMs: admittedAtMs + 5_000 },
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
