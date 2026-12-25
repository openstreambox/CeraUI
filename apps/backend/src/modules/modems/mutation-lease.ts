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
 * The ONE helper every mutating modem entrypoint routes through.
 *
 * It exists so that "does this path take the interlock" is answerable by reading
 * the entrypoint rather than by auditing what it calls. Two shapes, and the
 * difference is exactly whether the mutation can cost connectivity:
 *
 *   withModemMutation          — lease only. For a mutation that cannot leave the
 *                                device in a state a rollback would have to
 *                                restore (a SIM PIN submit, a network scan).
 *   withJournaledModemMutation — lease PLUS a durable armed journal entry written
 *                                BEFORE the mutation runs and cancelled only after
 *                                it is confirmed. For anything that can cost the
 *                                bond link: APN/roaming/band/5G/USB-mode.
 *
 * IDENTITY IS FAIL-CLOSED. The identity contract permits an omitted `stable_key`,
 * and a mutation target without a resolvable physical key cannot be journaled,
 * cannot be rolled back, and cannot be re-found after a re-enumeration — so it is
 * refused with the typed `identity_unresolved` before anything is written and
 * before anything is mutated. It is deliberately NOT a throw: this runs at an RPC
 * boundary where a throw becomes an opaque failure the operator cannot act on.
 */

import { randomUUID } from "node:crypto";

import type {
	ModemMutationEntry,
	ModemMutationKind,
	ModemMutationRefusal,
} from "@ceraui/rpc/schemas";
import { MODEM_MUTATION_JOURNAL_VERSION } from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import {
	getNetworkInterfaces,
	isHeldOutByModemBlock,
} from "../network/network-interfaces.ts";
import { isForwardActive } from "../streaming/forward-activity.ts";
import {
	currentLifecycleHolder,
	getMutationBlocks,
	isLifecycleHeld,
	type ModemJournalLease,
	type ModemMutationLease,
	tryAcquireModemJournalKey,
	tryAcquireModemMutation,
	tryAcquireModemRestartKey,
} from "../streaming/lifecycle-admission.ts";
import {
	isHelperRecoveryPending,
	isRecoveryPending,
} from "../streaming/recovery-barrier.ts";
import { getModem, getModemIds } from "./modems-state.ts";
import { refreshMutationBlocks } from "./mutation-blocks.ts";
import { modemStableKeyForIfname } from "./mutation-identity.ts";
import {
	commitMutationEntry,
	journalNow,
	nextEntry,
	removeMutationEntry,
} from "./mutation-journal.ts";
import { persistMutationFailure } from "./mutation-journal-retirement.ts";
import { captureModemJournalIdentity } from "./mutation-rollback.ts";

export type MutationOutcome<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly refusal: ModemMutationRefusal };

export type JournaledMutation = {
	readonly entry: ModemMutationEntry;
	/** Journal the switch to `executing` before the disruptive call is made. */
	markExecuting(): Promise<void>;
	/** Journal `failed`; the device stays fail-closed until acknowledged. */
	markFailed(detail: string): Promise<void>;
};

function refuse<T>(refusal: ModemMutationRefusal): MutationOutcome<T> {
	return { ok: false, refusal };
}

/**
 * Acquire the lease for a transaction whose confirmation is DEFERRED past the
 * caller's return — the remote `modem.reconfig` watchdog is the live example.
 * The caller owns `release()` and must call it once the transaction has confirmed,
 * auto-reverted, or reached an acknowledged terminal failure.
 */
export function beginModemMutation(stableKey: string | undefined):
	| { readonly ok: true; readonly lease: ModemMutationLease }
	| {
			readonly ok: false;
			readonly refusal: ModemMutationRefusal;
	  } {
	if (stableKey === undefined || stableKey === "") {
		return { ok: false, refusal: "identity_unresolved" };
	}
	const admission = tryAcquireModemMutation(stableKey);
	return admission.admitted
		? { ok: true, lease: admission.lease }
		: { ok: false, refusal: admission.refusal };
}

export async function withModemMutation<T>(
	stableKey: string | undefined,
	run: () => Promise<T>,
): Promise<MutationOutcome<T>> {
	const acquired = beginModemMutation(stableKey);
	if (!acquired.ok) return refuse(acquired.refusal);
	try {
		return { ok: true, value: await run() };
	} finally {
		acquired.lease.release();
	}
}

/**
 * Run a connectivity-losing mutation with a durable armed journal entry.
 *
 * The armed entry is committed through the full durability sequence BEFORE `run`
 * is called, so a crash at any instant leaves a record startup replay can act on.
 * `run` reporting success cancels the entry (a durable delete); `run` throwing, or
 * reporting failure, journals `failed` and leaves the device blocked until an
 * operator acknowledges — never a silent fail-open.
 *
 * A journal write that does not commit ABORTS the mutation, because the whole
 * guarantee is that no connectivity-losing call is made without a recoverable
 * record of what it was about to change.
 *
 * A caller that has read under `withBackgroundModemLease` hands that lease on as
 * `background`: it becomes the full one here, so nobody else changes the modem
 * in between, and it stays the caller's to release.
 */
export async function withJournaledModemMutation<T>(
	stableKey: string | undefined,
	kind: ModemMutationKind,
	preState:
		| Readonly<Record<string, unknown>>
		| (() => Promise<
				| { readonly preState: Readonly<Record<string, unknown>> }
				| { readonly value: T }
		  >),
	run: (mutation: JournaledMutation) => Promise<{
		readonly confirmed: boolean;
		readonly value: T;
		readonly detail?: string;
	}>,
	background?: ModemJournalLease,
): Promise<MutationOutcome<T>> {
	const acquired = background
		? upgradeBackgroundLease(background)
		: beginModemMutation(stableKey);
	if (!acquired.ok) return refuse(acquired.refusal);
	const key = acquired.lease.stableKey;
	let captured: Readonly<Record<string, unknown>>;
	try {
		if (typeof preState === "function") {
			const prepared = await preState();
			if ("value" in prepared) {
				acquired.lease.release();
				return { ok: true, value: prepared.value };
			}
			captured = prepared.preState;
		} else {
			captured = preState;
		}
	} catch (error) {
		acquired.lease.release();
		throw error;
	}

	// A census that failed proves no unit; descriptors alone must not verify it.
	const identity = await captureModemJournalIdentity(key).catch(() => ({
		unitUnproven: true as const,
	}));
	const at = journalNow();
	let entry: ModemMutationEntry = {
		version: MODEM_MUTATION_JOURNAL_VERSION,
		stableKey: key,
		...identity,
		kind,
		state: "armed",
		attemptId: randomUUID(),
		startedAt: at,
		updatedAt: at,
		preState: { ...captured },
		history: [{ state: "armed", at }],
	};

	try {
		await commitMutationEntry(entry);
	} catch (err) {
		try {
			await persistMutationFailure(
				nextEntry(entry, "failed", journalNow(), "mutation was not dispatched"),
			);
			await refreshMutationBlocks().catch(() => undefined);
		} finally {
			acquired.lease.release();
		}
		logger.error("refusing a modem mutation: its journal did not commit", {
			module: "modems",
			stableKey: key,
			kind,
			err,
		});
		return refuse("mutation_blocked");
	}

	const advance = async (
		state: ModemMutationEntry["state"],
		detail?: string,
	): Promise<void> => {
		entry = nextEntry(entry, state, journalNow(), detail);
		await commitMutationEntry(entry);
	};

	try {
		const result = await run({
			entry,
			markExecuting: () => advance("executing"),
			markFailed: (detail) => advance("failed", detail),
		});
		if (result.confirmed) {
			await advance("completed");
			try {
				await removeMutationEntry(key);
			} catch (err) {
				logger.error("modem mutation retirement did not commit", {
					module: "modems",
					stableKey: key,
					err,
				});
				return refuse("mutation_blocked");
			}
			return { ok: true, value: result.value };
		}
		await advance("failed", result.detail ?? "mutation was not confirmed");
		return { ok: true, value: result.value };
	} catch (err) {
		await persistMutationFailure(
			nextEntry(
				entry,
				"failed",
				journalNow(),
				err instanceof Error ? err.message : String(err),
			),
		);
		throw err;
	} finally {
		// A published in-flight row remains authoritative until the journal is
		// refreshed. Keep its live lease through that publication.
		try {
			await refreshMutationBlocks().catch(() => undefined);
		} finally {
			acquired.lease.release();
		}
	}
}

function upgradeBackgroundLease(
	lease: ModemJournalLease,
): ReturnType<typeof beginModemMutation> {
	return lease.tryUpgrade()
		? { ok: true, lease: { ...lease, release: () => undefined } }
		: {
				ok: false,
				refusal: backgroundModemRefusal(lease.stableKey) ?? "recovery_pending",
			};
}

/** A held unit can return on a different port. Use the same physical
 * evidence as bond admission, including a modem without an address. */
export function backgroundModemBlock(
	stableKey: string,
): ModemMutationRefusal | undefined {
	const blocks = getMutationBlocks();
	if (!blocks.length) return undefined;
	const direct = blocks.find((block) => block.stableKey === stableKey);
	if (direct) return direct.refusal;
	const interfaces = getNetworkInterfaces();
	const names = new Set(Object.keys(interfaces));
	for (const id of getModemIds()) {
		const name = getModem(id)?.ifname;
		if (name) names.add(name);
	}
	for (const name of names) {
		if (modemStableKeyForIfname(name) !== stableKey) continue;
		const block = blocks.find((candidate) =>
			isHeldOutByModemBlock(name, interfaces[name], [candidate]),
		);
		if (block) return block.refusal;
	}
	return undefined;
}

/** Also checked at disruptive dispatch: a background key allows a concurrent Start. */
export function backgroundModemRefusal(
	stableKey: string,
): ModemMutationRefusal | undefined {
	if (isRecoveryPending()) return "recovery_pending";
	const block = backgroundModemBlock(stableKey);
	if (block) return block;
	if (isForwardActive() || isLifecycleHeld()) return "streaming_active";
	return undefined;
}

/**
 * A background dial or reconnect of ONE modem: the status poll bringing a
 * dropped automatic profile back, or replacing a bearer that carries nothing.
 *
 * Unlike `withModemMutation` it takes the same-key journal lease, so it still
 * excludes every other mutation of this modem (an operator's save waits or is
 * refused with `mutation_in_progress`) but never refuses a Stream Start: a dial
 * can wait up to 45 s for NetworkManager, and a stream that cannot start for a
 * reason the operator did not cause is worse than a link joining mid-launch.
 * It never begins during journal replay, on a blocked identity, while a stream
 * is being launched or forwarded, so it cannot change the link set under an
 * admission in progress.
 */
export async function withBackgroundModemLease<T>(
	stableKey: string | undefined,
	run: (lease: ModemJournalLease) => Promise<T>,
): Promise<MutationOutcome<T>> {
	if (stableKey === undefined || stableKey === "")
		return refuse("identity_unresolved");
	const refusal = backgroundModemRefusal(stableKey);
	if (refusal) return refuse(refusal);
	const lease = tryAcquireModemJournalKey(stableKey);
	if (!lease) return refuse("mutation_in_progress");
	try {
		return { ok: true, value: await run(lease) };
	} finally {
		lease.release();
	}
}

/** Refuse an operator restart during recovery, a link transition or forwarding. */
export function modemRestartAdmissionRefusal(
	stableKey: string,
): ModemMutationRefusal | undefined {
	if (isRecoveryPending() || isHelperRecoveryPending())
		return "recovery_pending";
	const block = getMutationBlocks().find(
		(candidate) => candidate.stableKey === stableKey,
	);
	if (block) return block.refusal;
	if (isForwardActive()) return "streaming_active";
	const holder = currentLifecycleHolder();
	if (holder !== undefined)
		return holder === "streaming" ? "streaming_active" : "mutation_in_progress";
	return undefined;
}

export async function withModemRestartLease<T>(
	stableKey: string | undefined,
	run: () => Promise<T>,
): Promise<MutationOutcome<T>> {
	if (stableKey === undefined || stableKey === "")
		return refuse("identity_unresolved");
	const refusal = modemRestartAdmissionRefusal(stableKey);
	if (refusal) return refuse(refusal);
	const lease = tryAcquireModemRestartKey(stableKey);
	if (!lease) return refuse("mutation_in_progress");
	try {
		return { ok: true, value: await run() };
	} finally {
		lease.release();
	}
}
