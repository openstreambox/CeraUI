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
 * Check the network type a modem comes back with after a restart that was
 * meant to apply it.
 *
 * On the FM350 a network-type write hangs the AT port, and whether the module
 * stored the new value before it hung is not certain: in one measured run the
 * value was stored and applied after the restart; in another the write timed
 * out and the module came back with its previous modes. So the save reports "restarting",
 * and the outcome is read when ModemManager lists the modem again.
 */

import { logger } from "../../helpers/logger.ts";

/** Past this, a restart that never came back is no longer waited for. */
export const NETWORK_TYPE_CHECK_BOUND_MS = 10 * 60_000;

interface Expectation {
	readonly requested: string;
	readonly label: string;
	readonly at: number;
	/**
	 * ModemManager's index for the modem before the restart. A module restart
	 * always comes back under a new index, so the old object (still listed
	 * while ModemManager catches up) never answers for the restarted one.
	 */
	previousId?: number;
}

export type NetworkTypeCheck =
	| { readonly kind: "applied"; readonly label: string }
	| {
			readonly kind: "not-applied";
			readonly label: string;
			readonly requested: string;
			readonly active: string | null;
	  };

const expected = new Map<string, Expectation>();

export function expectNetworkTypeAfterRestart(
	stableKey: string,
	requested: string,
	label: string,
	now: number = Date.now(),
	previousId?: number,
): void {
	expected.set(stableKey, {
		requested,
		label,
		at: now,
		...(previousId !== undefined ? { previousId } : {}),
	});
}

/**
 * Called when a modem is listed again. Answers once per expectation, and
 * nothing for a modem no restart was waiting on.
 */
/**
 * The pre-restart object is gone from the roster, so its index is free again:
 * ModemManager may give the restarted modem the same one (after its own
 * restart, a single modem comes back at 0), and that reading then counts.
 */
export function notePreRestartModemGone(id: number): void {
	for (const entry of expected.values()) {
		if (entry.previousId === id) delete entry.previousId;
	}
}

export function checkNetworkTypeAfterRestart(
	stableKey: string | undefined,
	active: string | null,
	id: number | undefined,
	now: number = Date.now(),
): NetworkTypeCheck | undefined {
	if (stableKey === undefined) return undefined;
	const entry = expected.get(stableKey);
	if (entry === undefined) return undefined;
	if (now - entry.at > NETWORK_TYPE_CHECK_BOUND_MS) {
		expected.delete(stableKey);
		return undefined;
	}
	// A first read that has no mode yet decides nothing; a later one will. The
	// pre-restart object decides nothing either.
	if (active === null) return undefined;
	if (entry.previousId !== undefined && id === entry.previousId)
		return undefined;
	expected.delete(stableKey);
	if (active === entry.requested) {
		logger.info("modem came back on the requested network type", {
			stable_key: stableKey,
			network_type: active,
		});
		return { kind: "applied", label: entry.label };
	}
	logger.warn("modem came back without the requested network type", {
		stable_key: stableKey,
		requested: entry.requested,
		active,
	});
	return {
		kind: "not-applied",
		label: entry.label,
		requested: entry.requested,
		active,
	};
}

export function resetNetworkTypeRestartChecksForTest(): void {
	expected.clear();
}
