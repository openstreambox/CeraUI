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
  here: until the device is neither activating nor deactivating, or until the
  bound. An unreadable state is not an answer; it keeps waiting. Read-only.
*/

import { getms } from "../../helpers/time.ts";
import { nmDeviceProp } from "../network/network-manager.ts";

export const WIFI_DEVICE_SETTLE = { pollMs: 1_000, maxMs: 60_000 } as const;

/** NetworkManager device states from "prepare" to "secondaries", and "deactivating". */
function changing(state: number): boolean {
	return (state >= 40 && state <= 90) || state === 110;
}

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
	const until = (ms: number) =>
		new Promise<undefined>((resolve) => {
			setTimeout(resolve, Math.max(0, ms)).unref?.();
		});
	for (;;) {
		const left = deadline - now();
		if (left <= 0) return;
		const state = await Promise.race([
			readState(ifname).catch(() => Number.NaN),
			until(left),
		]);
		if (state === undefined) return;
		if (!Number.isNaN(state) && !changing(state)) return;
		const wait = Math.min(pollMs, deadline - now());
		if (wait <= 0) return;
		await until(wait);
	}
}
