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

/*
  READ THE MODEM LIST WHEN A ROW APPEARS WITHOUT ITS MODEM.

  ModemManager announces a modem on D-Bus, so its row is on the page at once.
  The saved APN settings, the SIM's number and the USB mode are joined to that
  row by the modem's index, and only a read of the modem list fills them in.
  A modem that is plugged in again gets a new index: until the next status
  poll, up to 30 s later, its row had no settings to show.

  So a row whose index the modem list does not hold asks for that read at once,
  and again every `UNLISTED_MODEM_REREAD_MS` while the index stays unknown:
  another read may already have been running when the modem came, or the modem
  did not answer yet. After `UNLISTED_MODEM_READS` reads for one index the
  status poll is left to find it. A read that was skipped does not count.

  A row kept from a ModemManager that stopped or restarted names an old index
  and asks for nothing.
*/

import { logger } from "../../helpers/logger.ts";
import {
	REASON_MM_RESTARTING,
	REASON_MM_UNAVAILABLE,
} from "../cellular/dbus-modem-cache.ts";
import type { DbusModemView } from "./modem-wire-adapters.ts";

export const UNLISTED_MODEM_REREAD_MS = 5_000;
export const UNLISTED_MODEM_READS = 3;

type RowView = Pick<DbusModemView, "runtimeId" | "availabilityReason">;

export interface UnlistedModemReadDeps {
	readonly views: () => readonly RowView[];
	readonly isListed: (id: number) => boolean;
	/**
	 * Reads the modem list. Resolves once that read is over, with `false` when it
	 * was skipped because other modem work was running.
	 */
	readonly read: () => Promise<boolean>;
}

export interface UnlistedModemRead {
	/** The rows changed: ask for a read if one of them has no modem yet. */
	check(): void;
	stop(): void;
}

export function createUnlistedModemRead(
	deps: UnlistedModemReadDeps,
): UnlistedModemRead {
	/** Reads made or running so far, for each index that is not listed. */
	const asked = new Map<number, number>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let reading = false;
	let stopped = false;

	const waiting = (): number[] => {
		const unlisted = new Set(
			deps
				.views()
				.filter(
					({ availabilityReason: reason }) =>
						reason !== REASON_MM_RESTARTING && reason !== REASON_MM_UNAVAILABLE,
				)
				.map((view) => view.runtimeId)
				.filter((id) => !deps.isListed(id)),
		);
		for (const id of asked.keys()) if (!unlisted.has(id)) asked.delete(id);
		return [...unlisted].filter(
			(id) => (asked.get(id) ?? 0) < UNLISTED_MODEM_READS,
		);
	};

	const readNow = async (): Promise<void> => {
		const ids = waiting();
		if (ids.length === 0) return;
		for (const id of ids) asked.set(id, (asked.get(id) ?? 0) + 1);
		reading = true;
		let skipped = false;
		try {
			skipped = !(await deps.read());
		} catch (error) {
			logger.error("Modem list read for a new modem failed", { error });
		} finally {
			reading = false;
		}
		if (stopped) return;
		if (skipped) {
			for (const id of ids) {
				const count = asked.get(id);
				if (count !== undefined) asked.set(id, count - 1);
			}
		}
		const left = waiting();
		if (left.length === 0) return;
		// A modem that came during this read gets its own at once.
		const isNew = left.some((id) => !asked.has(id));
		timer = setTimeout(
			() => {
				timer = undefined;
				void readNow();
			},
			isNew ? 0 : UNLISTED_MODEM_REREAD_MS,
		);
	};

	return {
		check() {
			if (stopped) return;
			// Also during a read: an index that left starts over when it returns.
			// A modem nobody asked for yet does not wait behind another's reread.
			const isNew = waiting().some((id) => !asked.has(id));
			if (!isNew || reading) return;
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			void readNow();
		},
		stop() {
			stopped = true;
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
		},
	};
}
