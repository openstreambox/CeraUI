/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2026 CeraLive project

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

/*
  When nmcli gives up on an activation (its -w deadline, exit 3), NetworkManager
  keeps going. A caller that must know when that work has really ended waits
  here: until the device reports a state that ends an activation, or until the
  bound. An unreadable or "unknown" state is not an answer; it keeps waiting.
  Read-only.
*/

import { getms } from "../../helpers/time.ts";
import { nmDeviceProp } from "../network/network-manager.ts";

export const WIFI_DEVICE_SETTLE = { pollMs: 1_000, maxMs: 60_000 } as const;

/**
 * NetworkManager device states that end an activation: unmanaged,
 * unavailable, disconnected, activated and failed. Everything else (prepare
 * to secondaries, deactivating, and 0 "unknown") is not an answer yet.
 */
const SETTLED = new Set([10, 20, 30, 100, 120]);

async function readDeviceState(ifname: string): Promise<number> {
	const fields = await nmDeviceProp(ifname, "GENERAL.STATE");
	return Number.parseInt(fields?.[0] ?? "", 10);
}

/**
 * Resolves once NetworkManager reports `ifname` settled, or `maxMs` after the
 * call on the monotonic clock, whichever comes first. Each read is cut off at
 * the deadline too. Never rejects.
 */
export async function waitForWifiDeviceSettled(
	ifname: string,
	{
		pollMs = WIFI_DEVICE_SETTLE.pollMs,
		maxMs = WIFI_DEVICE_SETTLE.maxMs,
		readState = readDeviceState,
		now = getms,
	}: {
		pollMs?: number;
		maxMs?: number;
		readState?: (ifname: string) => Promise<number>;
		now?: () => number;
	} = {},
): Promise<void> {
	const deadline = now() + maxMs;
	// A timer that is cleared once it is no longer needed.
	const delay = (ms: number) => {
		const { promise: elapsed, resolve } = Promise.withResolvers<undefined>();
		const timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
		timer.unref?.();
		return { elapsed, cancel: () => clearTimeout(timer) };
	};
	for (;;) {
		const left = deadline - now();
		if (left <= 0) return;
		const cutoff = delay(left);
		const state = await Promise.race([
			readState(ifname).catch(() => Number.NaN),
			cutoff.elapsed,
		]);
		cutoff.cancel();
		if (state === undefined) return;
		if (SETTLED.has(state)) return;
		const wait = Math.min(pollMs, deadline - now());
		if (wait <= 0) return;
		await delay(wait).elapsed;
	}
}
