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
 * A restart ends only the process its probe found wedged, and an answer that
 * reports the session released after the probe gave up still calls it off.
 */
import type { EngineSessionReply } from "./cerastream-backend.ts";
import {
	engineStartedBefore,
	type RunningEngine,
} from "./engine-unit-state.ts";
import {
	WEDGE_RELEASED_LATE,
	WEDGE_RELEASED_SENDER_REMAINS,
	type WedgedStop,
	type WedgeProbe,
} from "./stream-session-orchestrator.ts";

/** How long the probe waits for a fresh connection and its answer. */
export const WEDGE_PROBE_ASK_MS = 2_000;

export type WedgeProbeIo = {
	readonly running: () => Promise<RunningEngine | undefined>;
	/**
	 * `onLateReply` hears an answer that came after the ask gave up. `current`
	 * is read after the snapshot, before an empty one is confirmed by a Stop.
	 */
	readonly ask: (
		onLateReply: (reply: EngineSessionReply) => void,
		current: () => boolean,
	) => Promise<EngineSessionReply>;
};

type Examined = {
	readonly verdict: WedgeProbe;
	readonly engine?: RunningEngine;
	readonly released?: () => boolean;
};

async function examine(
	admittedAtMs: number,
	io: WedgeProbeIo,
	current: () => boolean,
): Promise<Examined> {
	let before: RunningEngine | undefined;
	try {
		before = await io.running();
	} catch {
		return { verdict: "unknown" };
	}
	if (!engineStartedBefore(before, admittedAtMs))
		return { verdict: "replaced" };
	let releasedLate = false;
	const reply = await io
		.ask((late) => {
			if (late === "none") releasedLate = true;
		}, current)
		.catch((): EngineSessionReply => "no-reply");
	let after: RunningEngine | undefined;
	try {
		after = await io.running();
	} catch {
		return { verdict: "unknown" };
	}
	if (after?.invocation !== before.invocation) return { verdict: "replaced" };
	switch (reply) {
		// The engine still holds the session, or cannot answer at all: both are
		// the deadlock, which only a process restart releases.
		case "session":
		case "no-reply":
			return {
				verdict: "wedged",
				engine: before,
				released: () => releasedLate,
			};
		case "none":
			return { verdict: "released" };
		case "no-report":
			return { verdict: "unknown" };
	}
}

export async function probeWedgedEngine(
	admittedAtMs: number,
	io: WedgeProbeIo,
	current: () => boolean = () => true,
): Promise<WedgeProbe> {
	return (await examine(admittedAtMs, io, current)).verdict;
}

export type WedgeRecoveryIo = WedgeProbeIo & {
	/** End `engine` and start the unit, while `current()` holds. */
	readonly restart: (
		engine: RunningEngine,
		current: () => boolean,
	) => Promise<void>;
	/** True when no sender of this device is left, owned or not. */
	readonly senderCleared: () => boolean;
};

/** The probe and the one restart it may lead to, for the same wedged Stop. */
export function createWedgeRecovery(io: WedgeRecoveryIo): {
	readonly probe: (stop: WedgedStop) => Promise<WedgeProbe>;
	readonly restart: (stop: WedgedStop) => Promise<void>;
} {
	const found = new WeakMap<
		WedgedStop,
		{ readonly engine: RunningEngine; readonly released: () => boolean }
	>();
	return {
		probe: async (stop) => {
			found.delete(stop);
			const { verdict, engine, released } = await examine(
				stop.admittedAtMs,
				io,
				stop.current,
			);
			if (engine !== undefined && released !== undefined)
				found.set(stop, { engine, released });
			// An idle engine does not end a sender that is left over.
			return verdict === "released" && !io.senderCleared()
				? "sender_remains"
				: verdict;
		},
		restart: async (stop) => {
			const wedge = found.get(stop);
			found.delete(stop);
			if (wedge === undefined) throw new Error("engine_restart_unconfirmed");
			// A sender left over would outlive the engine and hold the relay session.
			// Asked again afterwards, and for a late release: only a cleared sender
			// makes the Stop stopped.
			const requireSenderCleared = () => {
				if (!io.senderCleared()) throw new Error("sender_ownership_unproven");
			};
			requireSenderCleared();
			// Set when an answer that proved the engine idle after all called the
			// restart off. The restart reads it only before it ends the engine.
			let calledOff = false;
			try {
				await io.restart(wedge.engine, () => {
					if (wedge.released()) calledOff = true;
					return !calledOff && stop.current();
				});
			} catch (error) {
				if (!calledOff) throw error;
				throw new Error(
					io.senderCleared()
						? WEDGE_RELEASED_LATE
						: WEDGE_RELEASED_SENDER_REMAINS,
				);
			}
			requireSenderCleared();
		},
	};
}
