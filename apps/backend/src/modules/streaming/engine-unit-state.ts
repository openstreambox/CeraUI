/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * Whether the streaming engine's systemd unit has no process at all. A stream
 * runs inside the engine process, so a unit without one cannot be streaming,
 * whatever its control socket says. This is the evidence that lets a backend
 * restarted beside an engine that stays down settle an inherited carrying
 * line instead of holding the marker (and with it every update) until reboot.
 */
import { run } from "../../helpers/run.ts";
import { setup } from "../setup.ts";

export const ENGINE_UNIT = "cerastream.service";

function engineUnitProperties(stdout: string): Map<string, string> {
	const rows = new Map<string, string>();
	for (const line of stdout.split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) rows.set(line.slice(0, at), line.slice(at + 1).trim());
	}
	return rows;
}

function hasRunningMainProcess(rows: Map<string, string>): boolean {
	return (
		rows.get("LoadState") === "loaded" &&
		rows.get("ActiveState") === "active" &&
		rows.get("SubState") === "running" &&
		/^[1-9]\d*$/.test(rows.get("MainPID") ?? "")
	);
}

/** The engine process running now: its systemd invocation, PID and start time. */
export type RunningEngine = {
	readonly invocation: string;
	readonly mainPid: number;
	readonly startedAtMs: number | undefined;
};

/** Undefined unless the unit runs a main process under a real invocation. */
export function parseRunningEngine(stdout: string): RunningEngine | undefined {
	const rows = engineUnitProperties(stdout);
	const invocation = rows.get("InvocationID");
	if (
		!hasRunningMainProcess(rows) ||
		invocation === undefined ||
		!/^(?!0{32}$)[0-9a-f]{32}$/.test(invocation)
	)
		return undefined;
	return {
		invocation,
		mainPid: Number(rows.get("MainPID")),
		startedAtMs: parseEngineMainStartedAt(stdout),
	};
}

export async function runningEngine(): Promise<RunningEngine | undefined> {
	return parseRunningEngine(
		await run(
			"systemctl",
			[
				"show",
				ENGINE_UNIT,
				"--timestamp=unix",
				"--property=LoadState,ActiveState,SubState,MainPID,InvocationID,ExecMainStartTimestamp",
			],
			{ timeout: 2_000, maxBuffer: 4096 },
		),
	);
}

/**
 * True when the running engine started before `atMs`, by more than the
 * clock's resolution: no restart has replaced it since then.
 */
export function engineStartedBefore(
	engine: RunningEngine | undefined,
	atMs: number,
): engine is RunningEngine {
	return (
		engine?.startedAtMs !== undefined &&
		engine.startedAtMs + ENGINE_RESTART_MARGIN_MS < atMs
	);
}

/** How long the ended process gets to leave the unit before it is started. */
const WEDGED_EXIT_WAIT_MS = 3_000;
const WEDGED_EXIT_POLL_MS = 100;

/**
 * Recover a legacy engine whose teardown is blocked inside the process.
 * Only `wedged`, the process a probe found holding the session, is ended,
 * and only while `current()` holds after the last read of the unit: a
 * process that systemd or the watchdog put in its place is never touched.
 * The unit is then started, which leaves a replacement already running
 * alone, and a new invocation must be running afterwards.
 */
export async function restartWedgedEngine(
	wedged: RunningEngine,
	current: () => boolean,
): Promise<void> {
	const running = await runningEngine();
	if (
		running?.invocation !== wedged.invocation ||
		running.mainPid !== wedged.mainPid
	)
		throw new Error("engine_restart_replaced");
	if (!current()) throw new Error("engine_restart_withdrawn");
	// An ordinary restart waits out the unit's SIGTERM grace period on a wedge.
	process.kill(wedged.mainPid, "SIGKILL");
	// Until systemd reaps it, the unit still reads as running and a start
	// would do nothing.
	for (
		let waitedMs = 0;
		waitedMs < WEDGED_EXIT_WAIT_MS &&
		(await runningEngine().catch(() => wedged))?.invocation ===
			wedged.invocation;
		waitedMs += WEDGED_EXIT_POLL_MS
	)
		await new Promise((resolve) => setTimeout(resolve, WEDGED_EXIT_POLL_MS));
	await run("systemctl", ["start", ENGINE_UNIT], {
		timeout: 10_000,
		maxBuffer: 4096,
	});
	const replacement = await runningEngine();
	if (replacement === undefined || replacement.invocation === wedged.invocation)
		throw new Error("engine_restart_unconfirmed");
}

/**
 * `systemctl show` output proves a stopped engine only when the unit is
 * known, has no main process, and is inactive, failed, or waiting to restart
 * after a crash. Anything else (running, starting, stopping, not installed
 * under this name, unparseable) proves nothing. A phone-only box has no engine
 * to run elsewhere, so there a unit that is missing or masked counts as well.
 */
export function parseEngineUnitStopped(
	stdout: string,
	phoneOnly = false,
): boolean {
	const rows = engineUnitProperties(stdout);
	const load = rows.get("LoadState");
	const known =
		load === "loaded" ||
		(phoneOnly && (load === "not-found" || load === "masked"));
	if (!known || rows.get("MainPID") !== "0") return false;
	const active = rows.get("ActiveState");
	return (
		active === "inactive" ||
		active === "failed" ||
		(active === "activating" && rows.get("SubState") === "auto-restart")
	);
}

export async function engineUnitStopped(
	show: () => Promise<string> = () =>
		run(
			"systemctl",
			[
				"show",
				ENGINE_UNIT,
				"--property=LoadState,ActiveState,SubState,MainPID",
			],
			{ timeout: 3_000, maxBuffer: 4096 },
		),
): Promise<boolean> {
	try {
		return parseEngineUnitStopped(await show(), setup.engine === "none");
	} catch {
		return false;
	}
}

/**
 * When the engine unit's running main process started, in epoch milliseconds,
 * or undefined unless the unit is loaded, active and running with a main
 * process. Read as `systemctl show --timestamp=unix` (`@<seconds>`).
 */
export function parseEngineMainStartedAt(stdout: string): number | undefined {
	const rows = engineUnitProperties(stdout);
	if (!hasRunningMainProcess(rows)) return undefined;
	const stamp = /^@(\d+)$/.exec(rows.get("ExecMainStartTimestamp") ?? "");
	if (stamp === null) return undefined;
	const seconds = Number(stamp[1]);
	return Number.isSafeInteger(seconds) && seconds > 0
		? seconds * 1000
		: undefined;
}

export async function engineMainStartedAt(
	show: () => Promise<string> = () =>
		run(
			"systemctl",
			[
				"show",
				ENGINE_UNIT,
				"--timestamp=unix",
				"--property=LoadState,ActiveState,SubState,MainPID,ExecMainStartTimestamp",
			],
			{ timeout: 3_000, maxBuffer: 4096 },
		),
): Promise<number | undefined> {
	try {
		return parseEngineMainStartedAt(await show());
	} catch {
		return undefined;
	}
}

/**
 * Clock resolution plus slack: the start time is whole seconds, the marker's
 * mtime is sub-second. An engine counts as started after the marker only when
 * its start is later by more than this.
 */
export const ENGINE_RESTART_MARGIN_MS = 2_000;

/**
 * True only when the engine process running now started after the stream's
 * marker was last dated. A session lives inside one engine process, and the
 * marker is touched right before every Start dispatch and at every commit to
 * streaming (its content is not rewritten while it stays the same), so the
 * stream it stands for ran on an engine that is gone. Unknown either way
 * proves nothing.
 */
export function engineStartedAfterMarker(
	engineStartedAtMs: number | undefined,
	markerWrittenAtMs: number | undefined,
): boolean {
	return (
		engineStartedAtMs !== undefined &&
		markerWrittenAtMs !== undefined &&
		engineStartedAtMs > markerWrittenAtMs + ENGINE_RESTART_MARGIN_MS
	);
}
