import { expect, spyOn, test } from "bun:test";
import * as runModule from "../helpers/run.ts";
import {
	ENGINE_RESTART_MARGIN_MS,
	ENGINE_UNIT,
	engineMainStartedAt,
	engineStartedAfterMarker,
	engineUnitStopped,
	parseEngineMainStartedAt,
	parseEngineUnitStopped,
	parseRunningEngine,
	restartWedgedEngine,
} from "../modules/streaming/engine-unit-state.ts";

const show = (rows: Record<string, string>) =>
	Object.entries(rows)
		.map(([key, value]) => `${key}=${value}`)
		.join("\n");

test("only a known unit without a process proves a stopped engine", () => {
	for (const [rows, stopped] of [
		[
			{
				LoadState: "loaded",
				ActiveState: "inactive",
				SubState: "dead",
				MainPID: "0",
			},
			true,
		],
		[
			{
				LoadState: "loaded",
				ActiveState: "failed",
				SubState: "failed",
				MainPID: "0",
			},
			true,
		],
		[
			{
				LoadState: "loaded",
				ActiveState: "activating",
				SubState: "auto-restart",
				MainPID: "0",
			},
			true,
		],
		// Running, starting or stopping: a process exists or may.
		[
			{
				LoadState: "loaded",
				ActiveState: "active",
				SubState: "running",
				MainPID: "812",
			},
			false,
		],
		[
			{
				LoadState: "loaded",
				ActiveState: "activating",
				SubState: "start",
				MainPID: "812",
			},
			false,
		],
		// Starting before its main process exists: only a restart wait counts.
		[
			{
				LoadState: "loaded",
				ActiveState: "activating",
				SubState: "start-pre",
				MainPID: "0",
			},
			false,
		],
		[
			{
				LoadState: "loaded",
				ActiveState: "deactivating",
				SubState: "stop-sigterm",
				MainPID: "812",
			},
			false,
		],
		// A process that outlived a failed state is still a process.
		[
			{
				LoadState: "loaded",
				ActiveState: "failed",
				SubState: "failed",
				MainPID: "812",
			},
			false,
		],
		// Not installed under this name: the engine may run elsewhere.
		[
			{
				LoadState: "not-found",
				ActiveState: "inactive",
				SubState: "dead",
				MainPID: "0",
			},
			false,
		],
		[{ ActiveState: "inactive", MainPID: "0" }, false],
	] as const) {
		expect(parseEngineUnitStopped(show(rows))).toBe(stopped);
	}
	expect(parseEngineUnitStopped("")).toBe(false);
	expect(parseEngineUnitStopped("garbage")).toBe(false);
});

test("a failing systemctl proves nothing", async () => {
	expect(
		await engineUnitStopped(async () => {
			throw new Error("systemctl unavailable");
		}),
	).toBe(false);
	expect(
		await engineUnitStopped(async () =>
			show({ LoadState: "loaded", ActiveState: "failed", MainPID: "0" }),
		),
	).toBe(true);
	expect(ENGINE_UNIT).toBe("cerastream.service");
});

const running = {
	LoadState: "loaded",
	ActiveState: "active",
	SubState: "running",
	MainPID: "2164213",
	ExecMainStartTimestamp: "@1795986612",
};

const wedged = {
	invocation: "1".repeat(32),
	mainPid: 2164213,
	startedAtMs: 1_795_986_612_000,
};

function restartBench(reads: string[]) {
	const ran = spyOn(runModule, "run").mockImplementation(
		async (_command, [action]) =>
			action === "show" ? (reads.shift() ?? "") : "",
	);
	const killed: Array<[number, unknown]> = [];
	const kill = spyOn(process, "kill").mockImplementation(((
		pid: number,
		signal?: unknown,
	) => {
		killed.push([pid, signal]);
		return true;
	}) as typeof process.kill);
	return {
		steps: () => ran.mock.calls.map(([, argv]) => argv[0]),
		killed,
		restore: () => {
			ran.mockRestore();
			kill.mockRestore();
		},
	};
}

test("the restart ends only the probed process, then starts the unit", async () => {
	const bench = restartBench([
		show({ ...running, InvocationID: "1".repeat(32) }),
		show({ LoadState: "loaded", ActiveState: "failed", MainPID: "0" }),
		show({ ...running, MainPID: "2164223", InvocationID: "2".repeat(32) }),
	]);
	try {
		await restartWedgedEngine(wedged, () => true);
		expect(bench.killed).toEqual([[2164213, "SIGKILL"]]);
		// `start`, never `restart`: a replacement already running is left alone.
		expect(bench.steps()).toEqual(["show", "show", "start", "show"]);
	} finally {
		bench.restore();
	}
});

test.each([
	["another invocation", { InvocationID: "2".repeat(32) }],
	[
		"another main process",
		{ InvocationID: "1".repeat(32), MainPID: "2164223" },
	],
] as const)(
	"an engine replaced since the probe is never ended: %s",
	async (_label, rows) => {
		const bench = restartBench([show({ ...running, ...rows })]);
		try {
			await expect(restartWedgedEngine(wedged, () => true)).rejects.toThrow(
				"engine_restart_replaced",
			);
			expect(bench.killed).toEqual([]);
			expect(bench.steps()).toEqual(["show"]);
		} finally {
			bench.restore();
		}
	},
);

test("a restart withdrawn while the unit was read ends nothing", async () => {
	let current = true;
	const ran = spyOn(runModule, "run").mockImplementation(async () => {
		// The operator's Stop lands while systemctl show is out.
		current = false;
		return show({ ...running, InvocationID: "1".repeat(32) });
	});
	const kill = spyOn(process, "kill");
	try {
		await expect(restartWedgedEngine(wedged, () => current)).rejects.toThrow(
			"engine_restart_withdrawn",
		);
		expect(kill).not.toHaveBeenCalled();
		expect(ran.mock.calls.map(([, argv]) => argv[0])).toEqual(["show"]);
	} finally {
		ran.mockRestore();
		kill.mockRestore();
	}
});

test("a restart that brings no new invocation is unconfirmed", async () => {
	const bench = restartBench([
		show({ ...running, InvocationID: "1".repeat(32) }),
		show({ LoadState: "loaded", ActiveState: "failed", MainPID: "0" }),
		show({ LoadState: "loaded", ActiveState: "failed", MainPID: "0" }),
	]);
	try {
		await expect(restartWedgedEngine(wedged, () => true)).rejects.toThrow(
			"engine_restart_unconfirmed",
		);
		expect(bench.killed).toEqual([[2164213, "SIGKILL"]]);
	} finally {
		bench.restore();
	}
});

test("a running engine is named by its invocation and start time", () => {
	expect(
		parseRunningEngine(show({ ...running, InvocationID: "a".repeat(32) })),
	).toEqual({
		invocation: "a".repeat(32),
		mainPid: 2164213,
		startedAtMs: 1_795_986_612_000,
	});
	for (const rows of [
		{ ...running, InvocationID: "0".repeat(32) },
		{ ...running, InvocationID: "" },
		{ ...running, InvocationID: "a".repeat(32), MainPID: "0" },
		{ ...running, InvocationID: "a".repeat(32), SubState: "stop-sigterm" },
	])
		expect(parseRunningEngine(show(rows))).toBeUndefined();
});

test("only a running unit with a main process has a start time", () => {
	expect(parseEngineMainStartedAt(show(running))).toBe(1_795_986_612_000);
	for (const rows of [
		{ ...running, LoadState: "not-found" },
		{ ...running, ActiveState: "activating", SubState: "start" },
		{ ...running, ActiveState: "deactivating", SubState: "stop-sigterm" },
		{ ...running, SubState: "reload" },
		{ ...running, MainPID: "0" },
		{ ...running, MainPID: "" },
		{ ...running, ExecMainStartTimestamp: "" },
		{ ...running, ExecMainStartTimestamp: "n/a" },
		{ ...running, ExecMainStartTimestamp: "Sun 2026-11-29 21:10:12 UTC" },
		{ ...running, ExecMainStartTimestamp: "@0" },
	])
		expect(parseEngineMainStartedAt(show(rows))).toBeUndefined();
	expect(parseEngineMainStartedAt("")).toBeUndefined();
});

test("the start time is read as unix seconds from the engine unit", async () => {
	const ran = spyOn(runModule, "run").mockResolvedValue(show(running));
	try {
		expect(await engineMainStartedAt()).toBe(1_795_986_612_000);
		expect(ran).toHaveBeenCalledTimes(1);
		const [command, args] = ran.mock.calls[0] ?? [];
		expect(command).toBe("systemctl");
		expect(args).toEqual([
			"show",
			"cerastream.service",
			"--timestamp=unix",
			"--property=LoadState,ActiveState,SubState,MainPID,ExecMainStartTimestamp",
		]);
	} finally {
		ran.mockRestore();
	}
	expect(ENGINE_UNIT).toBe("cerastream.service");
	expect(
		await engineMainStartedAt(async () => {
			throw new Error("systemctl missing");
		}),
	).toBeUndefined();
});

test("an engine counts as restarted only when it started clearly after the marker", () => {
	const written = 1_795_986_523_000;
	expect(
		engineStartedAfterMarker(
			written + ENGINE_RESTART_MARGIN_MS + 1_000,
			written,
		),
	).toBe(true);
	// Whole-second start times: a start in the marker's own second or the next
	// is not proof.
	expect(engineStartedAfterMarker(written + 1_000, written + 999)).toBe(false);
	expect(
		engineStartedAfterMarker(written + ENGINE_RESTART_MARGIN_MS, written),
	).toBe(false);
	expect(engineStartedAfterMarker(written - 60_000, written)).toBe(false);
	expect(engineStartedAfterMarker(undefined, written)).toBe(false);
	expect(engineStartedAfterMarker(written + 60_000, undefined)).toBe(false);
});
