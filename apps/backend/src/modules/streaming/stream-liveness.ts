import { isStreamReconcileHoldReleased } from "../system/stream-reconciliation-latch.ts";
import type { SessionLiveness } from "./stream-session-ownership.ts";

// The composition root installs its reader; early/cyclic consumers stay unknown.
let owner = { read: (): SessionLiveness => "unknown" };

/** Bind a reader and return the cleanup for a scoped binding. */
export function bindStreamLiveness(reader: () => SessionLiveness): () => void {
	const previous = owner;
	const binding = { read: reader };
	owner = binding;
	return () => {
		if (owner === binding) owner = previous;
	};
}

export function streamLiveness(): SessionLiveness {
	return owner.read();
}

// Until the session binds its reader a launch may be in flight, as far as
// anyone here can tell.
let launches = { read: (): boolean => true };

/** Bind whether a Start's launch is still in flight; returns the cleanup. */
export function bindStreamLaunchPending(reader: () => boolean): () => void {
	const previous = launches;
	const binding = { read: reader };
	launches = binding;
	return () => {
		if (launches === binding) launches = previous;
	};
}

/** True while a Start's launch has not settled, whatever liveness reads. */
export function isStreamLaunchPending(): boolean {
	return launches.read();
}

// Interlocks that predate session liveness read `is_streaming`, which stays false
// while a session is unconfirmed. Session ownership publishes that state here so
// disruptive network actions stay closed without projecting a live stream.
let unconfirmed = false;

/** Returns whether the published value changed. */
export function publishStreamSessionUnconfirmed(next: boolean): boolean {
	if (next === unconfirmed) return false;
	unconfirmed = next;
	return true;
}

/** True while the session cannot confirm that no stream is running. That
 * includes boot before the reconcile has returned or thrown: with no session
 * marker the session publishes idle until the reconcile begins, and radios and
 * modems are already listed by then. */
export function isStreamSessionUnconfirmed(): boolean {
	return unconfirmed || !isStreamReconcileHoldReleased();
}
