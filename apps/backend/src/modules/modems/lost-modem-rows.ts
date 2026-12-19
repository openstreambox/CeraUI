/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/**
 * Rows for modems the modem service has LOST while their USB device is still
 * plugged in.
 *
 * ModemManager drops a modem whose control port stops answering ("marking
 * modem as invalid") but leaves its USB device, and so its data interface,
 * where they are. Nothing then described that interface as a modem, and the
 * Network view filed it under Ethernet by name, with a bond toggle and a
 * shared-LAN role an operator could pick for a cellular data function.
 *
 * The interface still carries its USB lineage: the netif sweep marked it as
 * the data function of a device with a modem control port (`usb_modem_net`).
 * This module turns every such interface that no authoritative source claims
 * into a Cellular row of its own, keyed on the same `ID_PATH`-derived
 * `stable_key` the modem's real row used:
 *
 *  - for a grace period it reads as "waiting for the modem service", the same
 *    sentence an attach-time row uses, because a modem ModemManager is still
 *    probing looks exactly like this;
 *  - after it, "not responding";
 *  - while a restart this backend dispatched is in bound, "restarting".
 *
 * A not-responding modem whose USB id has a measured restart is restarted
 * ONCE (`usb-modem-restart.ts`), and not again for a long cooldown, so a module
 * that does not recover stays visible as not responding instead of cycling. The
 * restart runs under the modem's own background lease (so never during a
 * stream launch, journal replay or another change of that modem), and right
 * before the write it checks again that the interface is still unclaimed,
 * carries no address and is not held out.
 *
 * Interfaces deliberately held out of ModemManager (the per-device FM350
 * internal-call opt-in holds an inhibition for the whole call) are never
 * reported, and nothing is reported while the cellular stack itself is not up.
 * While ModemManager is not answering roster reads, rows keep waiting.
 */

import { PROVISIONAL_AVAILABILITY_REASON } from "../cellular/udev-provisional-cache.ts";
import type { ProjectedModemSource } from "./modem-wire-projection.ts";
import {
	lastModemRestartAt,
	modemRestartingSince,
	resolveUsbRestartTarget,
	USB_RESTART_QUALIFIED_IDS,
	type UsbRestartResult,
	type UsbRestartTarget,
	usbRestartClock,
} from "./usb-modem-restart.ts";

export const NOT_RESPONDING_AVAILABILITY_REASON = "modem_not_responding";
export const RESTARTING_AVAILABILITY_REASON = "modem_restarting";

/**
 * How long an unclaimed modem interface waits before it is called not
 * responding. ModemManager re-probes a modem after its own restart or a
 * re-enumeration within this; an FM350 restart took 72-84 s to USB and listing.
 */
export const LOST_MODEM_GRACE_MS = 120_000;
/** No automatic restart of the same modem within this window. */
export const LOST_MODEM_AUTO_RESTART_COOLDOWN_MS = 30 * 60_000;
/**
 * A restart that was refused (a stream starting, another change of the modem,
 * the slot busy) is asked again after this, not after the long cooldown.
 */
export const LOST_MODEM_REFUSED_RETRY_MS = 2 * 60_000;

export interface LostModemMarker {
	readonly vendor: string;
	readonly model: string;
	readonly vid_pid: string;
}

export interface LostModemDeps {
	readonly enabled: () => boolean;
	/**
	 * ModemManager answered a full roster read recently. While it does not, an
	 * unclaimed modem says nothing about that modem, so the row keeps waiting
	 * and nothing is restarted.
	 */
	readonly serviceAnswering: () => boolean;
	readonly netdevs: () => readonly string[];
	readonly marker: (ifname: string) => LostModemMarker | undefined;
	readonly stableKey: (ifname: string) => string | undefined;
	/** Any address the link could carry traffic on, the translator's included. */
	readonly hasAddress: (ifname: string) => boolean;
	/** Deliberately absent from ModemManager (internal-call inhibition, a hold). */
	readonly heldOut: (stableKey: string, ifname: string) => boolean;
	/** The USB ids a restart is qualified for. */
	readonly qualified: (vidPid: string) => boolean;
	readonly now: () => number;
	readonly schedule: (run: () => void, ms: number) => void;
	readonly rebroadcast: () => void;
	readonly resolveTarget: (
		ifname: string,
		stableKey: string,
	) => Promise<UsbRestartTarget | undefined>;
	/**
	 * Restart under the modem's own background lease, asking `guard` right
	 * before the write.
	 */
	readonly restart: (
		target: UsbRestartTarget,
		guard: () => boolean,
	) => Promise<UsbRestartResult>;
	/** Whether the interface is still a lost, idle modem (re-read at write time). */
	readonly stillLost: (ifname: string, stableKey: string) => boolean;
	readonly lastRestartAt: (stableKey: string) => number | undefined;
	readonly restartingSince: (
		stableKey: string,
		now: number,
	) => number | undefined;
}

export class LostModemRows {
	readonly #deps: LostModemDeps;
	/** First moment each key was seen unclaimed, while it stays unclaimed. */
	readonly #since = new Map<string, number>();
	readonly #restartPending = new Set<string>();
	/** Last automatic attempt per key, whatever came of it (lookup included). */
	readonly #attempted = new Map<string, number>();

	constructor(deps: LostModemDeps) {
		this.#deps = deps;
	}

	/**
	 * The rows for every unclaimed modem interface, as wire sources. Called in
	 * the synchronous wire build, after the authoritative sources, with the keys
	 * and interface names those sources already occupy.
	 */
	read(
		claimed: ReadonlySet<string>,
		claimedIfnames: ReadonlySet<string> = new Set(),
		waitingIfnames: ReadonlySet<string> = new Set(),
	): readonly ProjectedModemSource[] {
		const deps = this.#deps;
		if (!deps.enabled()) {
			this.#since.clear();
			return [];
		}
		const now = deps.now();
		const seen = new Set<string>();
		const rows: ProjectedModemSource[] = [];
		for (const ifname of deps.netdevs()) {
			const marker = deps.marker(ifname);
			if (marker === undefined) continue;
			// Named only by a roster that is not on the wire yet: never lost, but
			// listed as waiting, so the interface cannot vanish from both sections.
			if (waitingIfnames.has(ifname)) {
				rows.push(
					this.#row(
						ifname,
						undefined,
						`lost:${ifname}`,
						marker,
						PROVISIONAL_AVAILABILITY_REASON,
					),
				);
				continue;
			}
			// An interface a row already names is that row's, whatever key it was
			// derived under: a working modem never gets a second, "lost" row.
			if (claimedIfnames.has(ifname)) continue;
			const stableKey = deps.stableKey(ifname);
			if (stableKey !== undefined) {
				if (claimed.has(stableKey) || deps.heldOut(stableKey, ifname)) continue;
				if (seen.has(stableKey)) continue;
			}
			// Without a stable key the row is still listed, so the interface never
			// vanishes from both sections; nothing keyed (grace, restart) applies.
			const key = stableKey ?? `lost:${ifname}`;
			seen.add(key);
			rows.push(
				this.#row(
					ifname,
					stableKey,
					key,
					marker,
					this.#reason(ifname, stableKey, key, marker, now),
				),
			);
		}
		for (const key of [...this.#since.keys()]) {
			if (!seen.has(key)) this.#since.delete(key);
		}
		return rows;
	}

	#reason(
		ifname: string,
		stableKey: string | undefined,
		key: string,
		marker: LostModemMarker,
		now: number,
	): string {
		const deps = this.#deps;
		if (
			stableKey !== undefined &&
			(this.#restartPending.has(stableKey) ||
				deps.restartingSince(stableKey, now) !== undefined)
		)
			return RESTARTING_AVAILABILITY_REASON;
		let since = this.#since.get(key);
		if (since === undefined) {
			since = now;
			this.#since.set(key, now);
			// The row has to change on its own once the grace runs out, even if
			// nothing else broadcasts the roster in between.
			deps.schedule(() => deps.rebroadcast(), LOST_MODEM_GRACE_MS + 1_000);
		}
		// A modem service that is not answering says nothing about this modem.
		if (now - since < LOST_MODEM_GRACE_MS || !deps.serviceAnswering())
			return PROVISIONAL_AVAILABILITY_REASON;
		if (stableKey !== undefined)
			this.#maybeRestart(ifname, stableKey, marker, now);
		return stableKey !== undefined && this.#restartPending.has(stableKey)
			? RESTARTING_AVAILABILITY_REASON
			: NOT_RESPONDING_AVAILABILITY_REASON;
	}

	#maybeRestart(
		ifname: string,
		stableKey: string,
		marker: LostModemMarker,
		now: number,
	): void {
		const deps = this.#deps;
		if (this.#restartPending.has(stableKey)) return;
		if (!deps.qualified(marker.vid_pid) || deps.hasAddress(ifname)) return;
		const last = Math.max(
			deps.lastRestartAt(stableKey) ?? Number.NEGATIVE_INFINITY,
			this.#attempted.get(stableKey) ?? Number.NEGATIVE_INFINITY,
		);
		if (now - last < LOST_MODEM_AUTO_RESTART_COOLDOWN_MS) return;
		// Recorded before anything runs: a lookup that finds nothing, a refusal
		// and a dispatch all count, so nothing here can loop.
		this.#attempted.set(stableKey, now);
		this.#restartPending.add(stableKey);
		void (async () => {
			try {
				const target = await deps.resolveTarget(ifname, stableKey);
				if (target === undefined || target.vidPid !== marker.vid_pid) return;
				const result = await deps.restart(target, () =>
					deps.stillLost(ifname, stableKey),
				);
				if (result.kind === "refused") {
					// Nothing was written: ask again soon, not after the long cooldown,
					// and make sure something asks, also on a quiet roster.
					this.#attempted.set(
						stableKey,
						now -
							LOST_MODEM_AUTO_RESTART_COOLDOWN_MS +
							LOST_MODEM_REFUSED_RETRY_MS,
					);
					deps.schedule(
						() => deps.rebroadcast(),
						LOST_MODEM_REFUSED_RETRY_MS + 1_000,
					);
				}
			} catch {
				// Logged where it happened; the row simply reads not responding.
			} finally {
				this.#restartPending.delete(stableKey);
				deps.rebroadcast();
			}
		})();
	}

	#row(
		ifname: string,
		stableKey: string | undefined,
		allocationKey: string,
		marker: LostModemMarker,
		reason: string,
	): ProjectedModemSource {
		return {
			kind: "unmanaged",
			runtimeId: null,
			...(stableKey !== undefined ? { stableKey } : {}),
			allocationKey,
			ifname,
			name: `${marker.vendor} ${marker.model}`.trim() || ifname,
			networkType: { supported: [], active: null },
			// Nothing describes the radio or its SIM any more; a zeroed status or a
			// SIM claim would both be guesses.
			simVisibility: "opaque",
			additive: { availability_reason: reason },
		};
	}

	/** A signature of the rows, so a netif change rebroadcasts only on a change. */
	signature(
		claimed: ReadonlySet<string>,
		claimedIfnames: ReadonlySet<string>,
		waitingIfnames: ReadonlySet<string> = new Set(),
	): string {
		return JSON.stringify(
			this.read(claimed, claimedIfnames, waitingIfnames).map((row) => [
				row.allocationKey,
				row.ifname,
				row.additive?.availability_reason,
			]),
		);
	}

	reset(): void {
		this.#since.clear();
		this.#restartPending.clear();
		this.#attempted.clear();
	}
}

/** Real restart wiring, kept apart so tests inject their own. */
export const realLostModemRestartDeps: Pick<
	LostModemDeps,
	"resolveTarget" | "lastRestartAt" | "restartingSince" | "qualified" | "now"
> = {
	resolveTarget: (ifname, stableKey) =>
		resolveUsbRestartTarget(ifname, stableKey),
	lastRestartAt: lastModemRestartAt,
	restartingSince: modemRestartingSince,
	qualified: (vidPid) => USB_RESTART_QUALIFIED_IDS.has(vidPid),
	// The grace and the cooldowns are compared with the restart times above, so
	// they share that clock; it is monotonic, so a wall-clock step at boot does
	// not end the grace of a modem that is still being probed.
	now: usbRestartClock,
};
