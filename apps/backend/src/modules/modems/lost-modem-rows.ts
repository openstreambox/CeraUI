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
 * that does not recover stays visible as not responding instead of cycling.
 *
 * Interfaces deliberately held out of ModemManager (the per-device FM350
 * internal-call opt-in holds an inhibition for the whole call) are never
 * reported, and nothing is reported while the cellular stack itself is not up.
 */

import { PROVISIONAL_AVAILABILITY_REASON } from "../cellular/udev-provisional-cache.ts";
import type { ProjectedModemSource } from "./modem-wire-projection.ts";
import {
	lastModemRestartAt,
	modemRestartingSince,
	resolveUsbRestartTarget,
	restartUsbModem,
	type UsbRestartResult,
	type UsbRestartTarget,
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

export interface LostModemMarker {
	readonly vendor: string;
	readonly model: string;
	readonly vid_pid: string;
}

export interface LostModemDeps {
	readonly enabled: () => boolean;
	readonly netdevs: () => readonly string[];
	readonly marker: (ifname: string) => LostModemMarker | undefined;
	readonly stableKey: (ifname: string) => string | undefined;
	/** An IPv4 on the interface: it may carry traffic, so it is never restarted. */
	readonly hasIpv4: (ifname: string) => boolean;
	/** Deliberately absent from ModemManager (internal-call inhibition). */
	readonly heldOut: (stableKey: string) => boolean;
	readonly now: () => number;
	readonly schedule: (run: () => void, ms: number) => void;
	readonly rebroadcast: () => void;
	readonly resolveTarget: (
		ifname: string,
		stableKey: string,
	) => Promise<UsbRestartTarget | undefined>;
	readonly restart: (target: UsbRestartTarget) => Promise<UsbRestartResult>;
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

	constructor(deps: LostModemDeps) {
		this.#deps = deps;
	}

	/**
	 * The rows for every unclaimed modem interface, as wire sources. Called in
	 * the synchronous wire build, after every other source, with the keys those
	 * sources already occupy.
	 */
	read(
		claimed: ReadonlySet<string>,
		claimedIfnames: ReadonlySet<string> = new Set(),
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
			// An interface a row already names is that row's, whatever key it was
			// derived under: a working modem never gets a second, "lost" row.
			if (claimedIfnames.has(ifname)) continue;
			const marker = deps.marker(ifname);
			if (marker === undefined) continue;
			const stableKey = deps.stableKey(ifname);
			if (stableKey === undefined || claimed.has(stableKey)) continue;
			if (deps.heldOut(stableKey) || seen.has(stableKey)) continue;
			seen.add(stableKey);
			rows.push(
				this.#row(
					ifname,
					stableKey,
					marker,
					this.#reason(ifname, stableKey, marker, now),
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
		stableKey: string,
		marker: LostModemMarker,
		now: number,
	): string {
		const deps = this.#deps;
		if (
			this.#restartPending.has(stableKey) ||
			deps.restartingSince(stableKey, now) !== undefined
		)
			return RESTARTING_AVAILABILITY_REASON;
		let since = this.#since.get(stableKey);
		if (since === undefined) {
			since = now;
			this.#since.set(stableKey, now);
			// The row has to change on its own once the grace runs out, even if
			// nothing else broadcasts the roster in between.
			deps.schedule(() => deps.rebroadcast(), LOST_MODEM_GRACE_MS + 1_000);
		}
		if (now - since < LOST_MODEM_GRACE_MS)
			return PROVISIONAL_AVAILABILITY_REASON;
		this.#maybeRestart(ifname, stableKey, marker, now);
		return this.#restartPending.has(stableKey)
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
		if (this.#restartPending.has(stableKey) || deps.hasIpv4(ifname)) return;
		const last = deps.lastRestartAt(stableKey);
		if (last !== undefined && now - last < LOST_MODEM_AUTO_RESTART_COOLDOWN_MS)
			return;
		this.#restartPending.add(stableKey);
		void (async () => {
			try {
				const target = await deps.resolveTarget(ifname, stableKey);
				if (target === undefined || target.vidPid !== marker.vid_pid) return;
				await deps.restart(target);
			} finally {
				this.#restartPending.delete(stableKey);
				deps.rebroadcast();
			}
		})();
	}

	#row(
		ifname: string,
		stableKey: string,
		marker: LostModemMarker,
		reason: string,
	): ProjectedModemSource {
		return {
			kind: "unmanaged",
			runtimeId: null,
			stableKey,
			allocationKey: stableKey,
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
	): string {
		return JSON.stringify(
			this.read(claimed, claimedIfnames).map((row) => [
				row.stableKey,
				row.ifname,
				row.additive?.availability_reason,
			]),
		);
	}

	reset(): void {
		this.#since.clear();
		this.#restartPending.clear();
	}
}

/** Real restart wiring, kept apart so tests inject their own. */
export const realLostModemRestartDeps: Pick<
	LostModemDeps,
	"resolveTarget" | "restart" | "lastRestartAt" | "restartingSince"
> = {
	resolveTarget: (ifname, stableKey) =>
		resolveUsbRestartTarget(ifname, stableKey),
	restart: (target) => restartUsbModem(target, "not-responding"),
	lastRestartAt: lastModemRestartAt,
	restartingSince: modemRestartingSince,
};
