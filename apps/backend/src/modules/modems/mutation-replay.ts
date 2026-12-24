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
 * Startup replay of the durable modem-mutation journal.
 *
 * It prepares persistent cellular authority, then runs the state-by-state table
 * from `mutation-journal-state.ts` — the table is the rollback contract, so a change to
 * recovery behaviour is a change to a data table with a unit test rather than to
 * branchy startup code.
 *
 * It NEVER throws. A replay that could not settle every slot keeps the barrier
 * raised — unread or invalidated authority may still need its rollback — and
 * hands it to the one retry owner (`mutation-recovery-owner.ts`), which retries
 * with capped backoff until a complete readable replay lowers it. A barrier is
 * never left raised without that owner.
 */

import type { ModemMutationEntry } from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import {
	beginRecoveryBarrier,
	completeRecoveryBarrier,
	consumeRecoveryBarrierRaise,
	setRecoveryRetryOwner,
} from "../streaming/recovery-barrier.ts";
import { inventoryCellularAuthority } from "./cellular-authority-inventory.ts";

import {
	reconciledMutationJournalRevision,
	reconcileMutationBlocks,
} from "./mutation-blocks.ts";
import { startMutationDamageMonitor } from "./mutation-damage.ts";
import {
	commitMutationEntry,
	journalNow,
	listUnreadableSlots,
	nextEntry,
	readMutationEntry,
	removeMutationEntry,
	removeStaleCommitTemps,
	scanMutationEntries,
} from "./mutation-journal.ts";
import {
	settlePendingMutationRemovals,
	withHeldJournalKey,
} from "./mutation-journal-retirement.ts";
import {
	assertMutationJournalRevision,
	isMutationJournalRevisionCurrent,
	mutationJournalRevision,
} from "./mutation-journal-revision.ts";
import {
	presenceRecheckTarget,
	REPLAY_ABSENT_DETAIL,
	REPLAY_UNIDENTIFIED_DETAIL,
	replayActionFor,
} from "./mutation-journal-state.ts";
import {
	type MutationRecoveryDeps,
	requestMutationRecoveryCheck,
	scheduleMutationRecovery,
	sleepUnlessAborted,
	startMutationRecovery,
	stopMutationRecovery,
} from "./mutation-recovery-owner.ts";
import { captureModemState, rollbackMutation } from "./mutation-rollback.ts";
import { replayDeviceAbsenceProven } from "./router-subnet-recovery-device.ts";
// Side-effect imports: register each kind's rollback handler. Replay must not be
// the first caller to discover a kind has no way back — that would report an
// `unavailable` rollback for a mutation that is perfectly restorable.
import "./band-rollback.ts";
import "./carrier-config.ts";
import "./usb-mode-rollback.ts";

export interface ReplaySummary {
	readonly rolledBack: number;
	readonly pruned: number;
	readonly blocked: number;
	readonly quarantined: number;
	readonly unreadable: number;
}

async function advance(
	entry: ModemMutationEntry,
	state: ModemMutationEntry["state"],
	detail: string,
): Promise<void> {
	await commitMutationEntry(nextEntry(entry, state, journalNow(), detail));
}

/** The revision check and the write it authorizes share one same-key exclusion. */
function fenced(
	entry: ModemMutationEntry,
	revision: bigint,
	write: () => Promise<void>,
): Promise<void> {
	return withHeldJournalKey(entry.stableKey, async () => {
		assertMutationJournalRevision(revision);
		await write();
	});
}

// Allow the 1, 2, 4 and 8 second backoffs for USB enumeration to settle.
// Early wakeups must not use up the time available for hardware rollback.
const UNIT_SETTLE_MS = 15_000;
interface UnitRecovery {
	readonly since: Map<string, number>;
	readonly now: () => number;
}

async function replayEntry(
	entry: ModemMutationEntry,
	tally: {
		rolledBack: number;
		pruned: number;
		blocked: number;
		quarantined: number;
	},
	revision: bigint,
	units: UnitRecovery,
): Promise<void> {
	assertMutationJournalRevision(revision);
	const action = replayActionFor(entry.state);

	if (action === "prune" || action === "resume-archive") {
		await fenced(entry, revision, () => removeMutationEntry(entry.stableKey));
		tally.pruned += 1;
		return;
	}

	if (action === "remain-blocked") {
		tally.blocked += 1;
		return;
	}

	if (action === "recheck-presence") {
		let present: boolean | undefined;
		try {
			present =
				(await captureModemState(
					entry.stableKey,
					undefined,
					entry.state === "decommissioned" ? undefined : entry.unitLinkId,
				)) !== undefined;
		} catch (err) {
			// A settled row owes no rollback. Keep its existing refusal when
			// presence is unknown, without making the global replay incomplete.
			logger.warn("could not recheck modem presence during replay", {
				module: "modems",
				stableKey: entry.stableKey,
				err,
			});
		}
		assertMutationJournalRevision(revision);
		const target =
			present === undefined
				? undefined
				: presenceRecheckTarget(entry.state, present);
		if (target === undefined) {
			tally.blocked += 1;
			return;
		}
		await fenced(entry, revision, () =>
			advance(entry, target, "device presence re-checked at replay"),
		);
		tally.blocked += 1;
		return;
	}

	// Only consecutive readable observations count. A failed enumeration
	// or an unproved empty port starts a fresh interval on the next sighting.
	const since = units.since.get(entry.attemptId);
	units.since.delete(entry.attemptId);
	const outcome = await rollbackMutation(
		entry.kind,
		entry.stableKey,
		entry.preState,
		entry.unitLinkId,
		entry.unitUnproven === true,
	);
	assertMutationJournalRevision(revision);
	if (outcome === "restored") {
		await fenced(entry, revision, () => removeMutationEntry(entry.stableKey));
		tally.rolledBack += 1;
		return;
	}
	// After enumeration has had time to settle, hold only the affected
	// port and unit. Never submit a rollback against an unknown device.
	if (outcome === "presence-unknown") {
		const now = units.now();
		if (since === undefined || now - since < UNIT_SETTLE_MS) {
			units.since.set(entry.attemptId, since ?? now);
			throw new ReplayPresenceUnknownError();
		}
		await fenced(entry, revision, () =>
			advance(entry, "device-absent-quarantine", REPLAY_UNIDENTIFIED_DETAIL),
		);
		tally.quarantined += 1;
		return;
	}
	if (outcome === "absent" || outcome === "replaced") {
		// A different unit identified at the port shows the original is not
		// there; an empty port still needs the kernel's absence proof.
		if (outcome === "absent" && !(await replayDeviceAbsenceProven(entry))) {
			throw new ReplayPresenceUnknownError();
		}
		await fenced(entry, revision, () =>
			advance(entry, "device-absent-quarantine", REPLAY_ABSENT_DETAIL),
		);
		tally.quarantined += 1;
		return;
	}
	await fenced(entry, revision, () =>
		advance(
			entry,
			"failed",
			outcome === "unavailable"
				? "no rollback is available for this mutation kind"
				: outcome === "unproven"
					? "the modem's unit was not proven when the change began, so replay cannot verify it"
					: "rollback did not restore the journaled pre-state",
		),
	);
	tally.blocked += 1;
}

class ReplayPresenceUnknownError extends Error {
	override readonly name = "ReplayPresenceUnknownError";
	constructor() {
		super("modem absence could not be confirmed for replay");
	}
}

// Only a complete census can establish that a previously damaged slot cleared.
type ObserveCompleteCensus = (damaged: readonly string[]) => void;

export async function runMutationReplay(
	observe?: ObserveCompleteCensus,
	units: UnitRecovery = { since: new Map(), now: () => performance.now() },
): Promise<ReplaySummary> {
	const damaged = new Set<string>();
	const tally = { rolledBack: 0, pruned: 0, blocked: 0, quarantined: 0 };
	let otherFailures = 0;
	let incompletePublication = 0;
	try {
		await inventoryCellularAuthority("migrate");
	} catch {
		otherFailures++;
		logger.error("cellular authority migration incomplete; records preserved", {
			module: "modems",
		});
	}
	try {
		await settlePendingMutationRemovals();
		for (const name of await listUnreadableSlots()) damaged.add(name);
		const others: string[] = [];
		const hints = await scanMutationEntries(
			(name) => damaged.add(name),
			undefined,
			(name) => others.push(name),
		);
		await removeStaleCommitTemps(others);
		for (const name of damaged) {
			logger.error("modem mutation journal slot is unreadable; left in place", {
				module: "modems",
				slot: name,
			});
		}
		// Readable entries still replay beside a damaged slot. A row this second
		// inventory could not read was not replayed, so the pass is incomplete.
		for (const hint of hints) {
			try {
				const revision = mutationJournalRevision();
				const entry = await readMutationEntry(hint.stableKey);
				assertMutationJournalRevision(revision);
				if (entry === undefined) continue;
				await replayEntry(entry, tally, revision, units);
			} catch (err) {
				// Lost authority is an incomplete pass, never a verdict about the slot.
				otherFailures++;
				logger.error("modem mutation replay failed for one device", {
					module: "modems",
					stableKey: hint.stableKey,
					state: hint.state,
					err,
				});
			}
		}
		// Readable rows are published beside the damaged slots, which keep their
		// last published rows; the pass still counts as incomplete. A slot only
		// the publication census met damaged is damaged for the monitor too.
		const published = await reconcileMutationBlocks();
		for (const name of published.unreadable) damaged.add(name);
		if (published.unreadable.length > 0) incompletePublication = 1;
	} catch (err) {
		otherFailures++;
		logger.error("modem mutation replay did not complete", {
			module: "modems",
			err,
		});
	}
	if (otherFailures === 0) observe?.([...damaged]);
	// The summary counts each damaged file and the incomplete block publication.
	const summary: ReplaySummary = {
		...tally,
		unreadable: damaged.size + otherFailures + incompletePublication,
	};
	logger.info("modem mutation replay finished", {
		module: "modems",
		...summary,
	});
	return summary;
}

/** Settle submitted bookkeeping and read current blocks, without hardware rollback. */
async function journalReadsCompletely(
	observe: ObserveCompleteCensus,
): Promise<boolean> {
	await inventoryCellularAuthority("verify");
	await settlePendingMutationRemovals();
	const listed = await listUnreadableSlots();
	const published = await reconcileMutationBlocks();
	// The monitor sees every slot either census met damaged.
	const damaged = [...new Set([...listed, ...published.unreadable])];
	observe(damaged);
	return damaged.length === 0;
}

export interface MutationRecoveryOptions {
	/** Monotonic time for the USB identification interval. */
	readonly now?: () => number;
	/** Injected clock for the retry owner's backoff. */
	readonly sleep?: MutationRecoveryDeps["sleep"];
	/**
	 * Runs after the modem journal is readable and before admission opens.
	 * A false result keeps the barrier up.
	 */
	readonly beforeLower?: () => Promise<boolean>;
}

/**
 * Raise the admission barrier and replay, lowering it only with readable authority. The barrier
 * is raised synchronously so it is already up before the WS server starts
 * accepting the RPCs it gates. When the replay could not read everything, the
 * retry owner takes over; a later runtime raise is retried read-only.
 */
export async function initMutationRecovery(
	options: MutationRecoveryOptions = {},
): Promise<ReplaySummary> {
	stopMutationRecovery();
	beginRecoveryBarrier();
	consumeRecoveryBarrierRaise();
	const damage = startMutationDamageMonitor(requestMutationRecoveryCheck);
	const units: UnitRecovery = {
		since: new Map(),
		now: options.now ?? (() => performance.now()),
	};
	const summary = await runMutationReplay(damage.observe, units);
	const deps: MutationRecoveryDeps = {
		replay: async () =>
			(await runMutationReplay(damage.observe, units)).unreadable === 0,
		verify: () => journalReadsCompletely(damage.observe),
		sleep: options.sleep ?? sleepUnlessAborted,
	};
	startMutationRecovery();
	setRecoveryRetryOwner({
		schedule: () => scheduleMutationRecovery(deps, "verify"),
		cancel: stopMutationRecovery,
	});
	const readyForAdmission =
		options.beforeLower === undefined ? true : await options.beforeLower();
	if (
		summary.unreadable === 0 &&
		isMutationJournalRevisionCurrent(reconciledMutationJournalRevision()) &&
		readyForAdmission &&
		completeRecoveryBarrier()
	)
		return summary;
	scheduleMutationRecovery(
		deps,
		summary.unreadable === 0 ? "verify" : "replay",
	);
	return summary;
}
