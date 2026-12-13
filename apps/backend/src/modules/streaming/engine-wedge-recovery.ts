/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * Whether a Stop that ended in its deadline left the engine wedged. The engine
 * process is named by its systemd invocation: one that started after the Stop
 * was admitted, or that changes while the question is out, was restarted by
 * someone else (systemd, the watchdog), and is never restarted again here.
 */
import type { EngineSessionReply } from "./cerastream-backend.ts";
import {
	engineStartedBefore,
	type RunningEngine,
} from "./engine-unit-state.ts";
import type { WedgeProbe } from "./stream-session-orchestrator.ts";

/** How long the probe waits for a fresh connection and its answer. */
export const WEDGE_PROBE_ASK_MS = 2_000;

export type WedgeProbeIo = {
	readonly running: () => Promise<RunningEngine | undefined>;
	readonly ask: () => Promise<EngineSessionReply>;
};

export async function probeWedgedEngine(
	admittedAtMs: number,
	io: WedgeProbeIo,
): Promise<WedgeProbe> {
	let before: RunningEngine | undefined;
	try {
		before = await io.running();
	} catch {
		return "unknown";
	}
	if (!engineStartedBefore(before, admittedAtMs)) return "replaced";
	const reply = await io.ask().catch((): EngineSessionReply => "no-reply");
	let after: RunningEngine | undefined;
	try {
		after = await io.running();
	} catch {
		return "unknown";
	}
	if (after?.invocation !== before.invocation) return "replaced";
	switch (reply) {
		// The engine still holds the session, or cannot answer at all: both are
		// the deadlock, which only a process restart releases.
		case "session":
		case "no-reply":
			return "wedged";
		case "none":
			return "released";
		case "no-report":
			return "unknown";
	}
}
