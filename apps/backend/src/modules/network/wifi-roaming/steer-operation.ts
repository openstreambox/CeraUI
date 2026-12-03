/**
 * What one read of a radio means for the operation open on it: over, to be
 * undone with one clear, or still running. Live reads decide; the only time
 * here is the second a move has to start in.
 *
 * Pure. The operation's own write is already proven and confirmed.
 */

import { classify, type Sample, type WriteKind } from "./actuator-rules.ts";

/** A committed move that has not started by now is undone. */
export const CANCEL_MS = 1_000;
/** How often a radio with an open operation is read. */
export const READ_MS = 250;
/** A reply this late counts as lost. */
export const REPLY_MS = 25_000;

/** How an operation ended. */
export type Ending =
	/** A lock or move: the radio is settled where it was sent. */
	| "settled"
	/** The lock is gone and the radio is settled. */
	| "cleared"
	/** A radio that was only watched is back. */
	| "rejoined"
	/** Somebody else wrote. */
	| "taken-over"
	/** The write could not be proven to be ours. */
	| "ambiguous"
	/** The client does not hold what NetworkManager applied. */
	| "lock-mismatch"
	/** The same, after a clear. */
	| "set-rejected"
	/** NetworkManager refused the write, or it can no longer happen. */
	| "not-committed"
	| "teardown";

/** Why an operation's lock is cleared before the operation is over. */
export type Undo = "not-started" | "rejected" | "off-target" | "link-loss";

/** An open operation, as far as a read is judged against it. */
export type Open = Readonly<{
	/** `recovery`: a lost link on a lock that is not ours; nothing is written. */
	kind: WriteKind | "recovery";
	conn: string;
	/** The version our last write produced; for a recovery, the one read. */
	v: bigint;
	/** The lock that version has. */
	lock: string | null;
	/** The association the radio had when the write was admitted. */
	from: Readonly<{ bssid: string; t: number }> | null;
	/** When the commit was first seen. */
	committedMs: number | null;
}>;

export type Judgement =
	| Readonly<{ end: Ending; at?: string }>
	| Readonly<{ clear: Exclude<Undo, "rejected"> }>
	| Readonly<{ wait: true }>;

export function judge(op: Open, s: Sample, nowMs: number): Judgement {
	const wait: Judgement = { wait: true };
	const reads = [s.a1, s.a2];
	if (reads.some((a) => a.activeConnection !== op.conn))
		return { end: "teardown" };
	const c = classify(s);
	if (reads.some((a) => a.v !== op.v))
		return {
			end:
				op.kind === "recovery" && c.mismatch ? "lock-mismatch" : "taken-over",
		};
	if (c.mismatch) return { end: "lock-mismatch" };
	const write = op.kind === "lock" || op.kind === "move";
	if (c.phase === "link-loss") return write ? { clear: "link-loss" } : wait;
	// A position is read only on a settled radio.
	if (c.position === null) return wait;
	const here = c.position;
	if (op.kind === "clear") return { end: "cleared", at: here.bssid };
	if (op.kind === "recovery") return { end: "rejoined", at: here.bssid };
	if (here.bssid === op.lock) return { end: "settled", at: here.bssid };
	if (here.bssid !== op.from?.bssid || here.t !== op.from.t)
		return { clear: "off-target" };
	// Still on the association it was to leave: not started, or given up.
	return op.committedMs !== null && nowMs - op.committedMs >= CANCEL_MS
		? { clear: "not-started" }
		: wait;
}

/** How long until the radio has to be read again. */
export function waitsFor(op: Open, nowMs: number): number {
	if (op.kind !== "move" || op.committedMs === null) return READ_MS;
	const due = op.committedMs + CANCEL_MS - nowMs;
	return due > 0 ? Math.min(due, READ_MS) : READ_MS;
}

/** What a read of a radio without an operation opens, if it lost its link. */
export function openedBy(
	s: Sample,
	radio: Readonly<{
		/** The applied lock is ours. */
		owned: boolean;
		/** The client and NetworkManager disagree about its lock. */
		closed: boolean;
	}>,
): "clear" | "recovery" | null {
	const c = classify(s);
	if (c.phase !== "link-loss" || !c.bracketed) return null;
	if (c.mismatch || radio.closed) return null;
	return radio.owned ? "clear" : "recovery";
}
