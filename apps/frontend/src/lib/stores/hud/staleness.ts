/**
 * HUD staleness primitives — pure, rune-free.
 *
 * Houses the global staleness threshold helpers, receipt-based per-interface
 * staleness (by each feed's real backend cadence), the clock-gating predicates,
 * and the self-gating {@link createStalenessClock}. All rune-free so the gating
 * is fully unit-testable under plain vitest with fake timers; the reactive store
 * layers runes on top.
 */

import type { ModemList, NetifMessage } from "@ceraui/rpc/schemas";
import {
	CLOCK_INTERVAL_MS,
	MODEMS_STALE_THRESHOLD_MS,
	NETIF_STALE_THRESHOLD_MS,
	STALE_THRESHOLD_MS,
} from "./constants";

/** A timestamp is stale when it exists and is older than {@link STALE_THRESHOLD_MS}. Exported so components share the one global threshold. */
export function isTimestampStale(ts: number | null, now: number): boolean {
	if (ts == null) return false;
	return now - ts >= STALE_THRESHOLD_MS;
}

// ============================================
// Per-interface staleness (rune-free, receipt-based)
// ============================================

/** True once three 30 s modem reports have been missed. */
export function isModemsStale(modemsAt: number | null, now: number): boolean {
	return modemsAt != null && now - modemsAt >= MODEMS_STALE_THRESHOLD_MS;
}

/**
 * The moment from which missing `netif` frames count while streaming. While
 * idle, the backend sends `netif` only on a change, so a stream starting after
 * quiet minutes starts its 15 s grace from the stream start rather than from
 * the last idle frame.
 */
export function effectiveNetifHeardAt(
	netifAt: number | null,
	streamingStartedAt: number | null,
): number | null {
	if (netifAt == null) return streamingStartedAt;
	if (streamingStartedAt == null) return netifAt;
	return Math.max(netifAt, streamingStartedAt);
}

/**
 * True once three 5 s `netif` reports have been missed during a live stream.
 * While nothing streams, `netif` is sent on change only, so silence is normal.
 */
export function isNetifStale(
	netifAt: number | null,
	streaming: boolean,
	streamingStartedAt: number | null,
	now: number,
): boolean {
	if (!streaming) return false;
	const base = effectiveNetifHeardAt(netifAt, streamingStartedAt);
	return base != null && now - base >= NETIF_STALE_THRESHOLD_MS;
}

/**
 * Interfaces whose feed has stopped arriving on its backend cadence:
 *  - modems (`status.modems`, 30 s poll): stale after 90 s whether streaming or idle;
 *  - all `netif` interfaces (5 s poll while streaming): stale after 15 s while streaming.
 *
 * Unchanged reports refresh the receipt time, so reserve links that repeat the
 * same signal and keepalive bytes never turn stale while the box reports them.
 */
export function staleLinkInterfaces(
	modems: ModemList | undefined,
	netif: NetifMessage | undefined,
	modemsAt: number | null,
	netifAt: number | null,
	streaming: boolean,
	streamingStartedAt: number | null,
	now: number,
): Set<string> {
	const stale = new Set<string>();
	const modemsStale = isModemsStale(modemsAt, now);
	for (const [key, modem] of Object.entries(modems ?? {})) {
		if (modemsStale || modem.availability_reason === "modem_not_responding") {
			stale.add(modem.ifname || key);
		}
	}
	if (isNetifStale(netifAt, streaming, streamingStartedAt, now)) {
		for (const name of Object.keys(netif ?? {})) {
			stale.add(name);
		}
	}
	return stale;
}

/**
 * Whether the staleness clock needs to keep ticking. The clock only advances
 * `now` so a staleness flag can flip; once nothing can transition, ticking is
 * waste — a foot-gun on an always-foreground kiosk with no `visibilitychange`
 * relief. A tick is needed while `streaming`, or while a dropped link is still
 * inside the {@link STALE_THRESHOLD_MS} window counting toward `isFullyStale`.
 *
 * `connectionLostAt` is the one timestamp safe to gate on: set once on
 * disconnect and never refreshed, it ages out deterministically. Refresh-driven
 * sources (sensors/modems/wifi) are intentionally excluded — gating on them
 * would keep an idle-connected device awake forever (the wakeup we remove); their
 * staleness still resolves via one-shot latches (or while streaming), and
 * `isFullyStale` covers disconnect.
 */
export function isClockTickNeeded(
	streaming: boolean,
	connectionLostAt: number | null,
	now: number,
): boolean {
	if (streaming) return true;
	return (
		connectionLostAt != null && now - connectionLostAt < STALE_THRESHOLD_MS
	);
}

/**
 * The full clock gate: tick only when the document is visible AND a tick is
 * actually {@link isClockTickNeeded | needed}. A hidden document never ticks,
 * even mid-stream — there is no one watching for data to go stale.
 */
export function shouldClockRun(
	visible: boolean,
	streaming: boolean,
	connectionLostAt: number | null,
	now: number,
): boolean {
	return visible && isClockTickNeeded(streaming, connectionLostAt, now);
}

// ============================================
// Staleness clock (rune-free, gated)
// ============================================

export interface StalenessClock {
	/** Re-evaluate the gate and start/stop the interval to match. */
	sync(): void;
	/** Whether the interval is currently running. */
	isRunning(): boolean;
	/** Stop the interval and dispose. */
	stop(): void;
}

/**
 * A self-gating staleness clock. Unlike a bare {@link setInterval} it only runs
 * while `shouldRun()` holds: {@link StalenessClock.sync} starts or stops it on
 * demand, and each tick re-checks `shouldRun()` so the interval stops itself the
 * instant the staleness window elapses. Rune-free so the gating is unit-testable
 * under plain vitest with fake timers.
 */
export function createStalenessClock(
	shouldRun: () => boolean,
	onTick: () => void,
	intervalMs: number = CLOCK_INTERVAL_MS,
): StalenessClock {
	let handle: ReturnType<typeof setInterval> | null = null;

	const stop = (): void => {
		if (handle !== null) {
			clearInterval(handle);
			handle = null;
		}
	};

	const start = (): void => {
		if (handle !== null) return;
		handle = setInterval(() => {
			onTick();
			if (!shouldRun()) stop();
		}, intervalMs);
	};

	return {
		sync: () => {
			if (shouldRun()) start();
			else stop();
		},
		isRunning: () => handle !== null,
		stop,
	};
}
