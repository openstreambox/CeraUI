/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * OS staging recovery policy, pure: which round a failed attempt was, when an
 * automatic retry is due, and whether the device positively proves a failed
 * stage left nothing behind. Effects live in runtime.ts.
 */

import type { OsStageRecovery } from "@ceraui/rpc/schemas";
import { sha256Hex } from "../../../helpers/crypto.ts";
import type { OsAttemptOrigin } from "./os-attempt-origin.ts";
import { OS_VERSION_PATTERN, type OsChannelManifest } from "./os-manifest.ts";
import type { RaucStageSnapshot } from "./os-stage-recovery.ts";
import type { RootSlotStatus } from "./slot-status.ts";

export const OS_STAGE_AUTOMATIC_ROUNDS = 3;
export const OS_STAGE_FIRST_RETRY_DELAY_MS = 15 * 60_000;
export const OS_STAGE_SECOND_RETRY_DELAY_MS = 30 * 60_000;

/** The exact candidate a budget belongs to; a new signed pointer is a new key. */
export function osStageCandidateKey(manifest: OsChannelManifest): string {
	return [
		manifest.version,
		String(manifest.serial),
		manifest.channel,
		manifest.board,
		manifest.compatible,
		manifest.bundle.url,
		manifest.bundle.sha256,
	].join("|");
}

export function osStageCandidateVersion(candidateKey: string): string {
	return candidateKey.split("|")[0] ?? "";
}

export function osStageNoticeId(candidateKey: string): string {
	return sha256Hex(candidateKey).slice(0, 16);
}

export function startOsStageAttempt(
	record: OsStageRecovery | undefined,
	candidateKey: string,
	attemptId: string,
): OsStageRecovery {
	if (record?.candidateKey !== candidateKey)
		return {
			candidateKey,
			activeAttemptId: attemptId,
			attemptId,
			failedRounds: 0,
			nextRetryAt: null,
			mode: "automatic",
			reason: null,
		};
	return {
		...record,
		activeAttemptId: attemptId,
		attemptId,
		nextRetryAt: null,
	};
}

/** Counts the settled attempt as ONE failed round and picks what follows it. */
export function settleFailedOsStageRound(
	record: OsStageRecovery,
	mode: OsStageRecovery["mode"],
	reason: string,
	now: number,
): OsStageRecovery {
	const failedRounds = record.failedRounds + 1;
	const settled = { ...record, activeAttemptId: null, failedRounds, reason };
	switch (mode) {
		case "automatic":
			if (failedRounds < OS_STAGE_AUTOMATIC_ROUNDS)
				return {
					...settled,
					mode: "automatic",
					nextRetryAt:
						now +
						(failedRounds === 1
							? OS_STAGE_FIRST_RETRY_DELAY_MS
							: OS_STAGE_SECOND_RETRY_DELAY_MS),
				};
			return { ...settled, mode: "operator", nextRetryAt: null };
		case "operator":
		case "unsafe":
			return { ...settled, mode, nextRetryAt: null };
		default: {
			const unreachable: never = mode;
			return unreachable;
		}
	}
}

export type OsStagePermission =
	| "fresh" // no failed round for this candidate: stage normally
	| "retry" // a failed round exists and a new round is permitted now
	| "wait" // an automatic retry is scheduled for later
	| "paused"; // only the operator may start another round

export function osStagePermission(
	record: OsStageRecovery | undefined,
	candidateKey: string,
	now: number,
	manual: boolean,
): OsStagePermission {
	if (!record || record.candidateKey !== candidateKey) return "fresh";
	switch (record.mode) {
		case "unsafe":
			return "paused";
		case "operator":
			return manual ? "retry" : "paused";
		case "automatic":
			if (manual) return record.failedRounds > 0 ? "retry" : "fresh";
			if (record.nextRetryAt !== null && now < record.nextRetryAt)
				return "wait";
			return record.failedRounds > 0 ? "retry" : "fresh";
		default: {
			const unreachable: never = record.mode;
			return unreachable;
		}
	}
}

export type OsStageSettlementEvidence = {
	readonly raucOperation: "idle" | "running";
	readonly writerQuiescent: boolean;
	readonly rootSlots: readonly RootSlotStatus[];
	readonly healthyBootId: string | null;
	readonly bootId: string;
	readonly stagedReceiptPresent: boolean;
	readonly activationArmed: boolean;
};

/**
 * True only when every reading positively says the failed stage is over and
 * changed nothing that matters: RAUC idle, no surviving writer, this boot's
 * slot booted and healthy, the one other rootfs inactive and marked bad, and
 * no staged receipt or armed activation that could make the outcome a stage.
 * A good inactive target is NOT safe: RAUC marks a target good when an install
 * completes, so it may be a staged image nobody recorded.
 */
export function osStageFailureSettledSafely(
	evidence: OsStageSettlementEvidence,
): boolean {
	const rootfs = evidence.rootSlots;
	const booted = rootfs.filter((slot) => slot.state === "booted");
	const others = rootfs.filter((slot) => slot.state !== "booted");
	return (
		evidence.raucOperation === "idle" &&
		evidence.writerQuiescent &&
		!evidence.stagedReceiptPresent &&
		!evidence.activationArmed &&
		evidence.healthyBootId !== null &&
		evidence.healthyBootId === evidence.bootId &&
		rootfs.length === 2 &&
		booted.length === 1 &&
		booted[0]?.bootStatus === "good" &&
		others.length === 1 &&
		others[0]?.state === "inactive" &&
		others[0]?.bootStatus === "bad"
	);
}

/**
 * Why a settled `unsafe` record cannot be proven yet, or null when it can.
 * Order matters only for the reported reason: the first fact that blocks.
 */
export type OsStageUnsafeBlocker =
	| "install-live"
	| "stream-startup-hold"
	| "staged-receipt"
	| "activation-armed"
	| "boot-unproven"
	| "slots-unexpected"
	| "other-slot-next-boot"
	| "other-slot-holds-candidate"
	| "attempt-intent"
	| "origin-unknown"
	| "booted-slot-changed"
	| "candidate-unknown";

/**
 * One CeraUI start this device recorded: its boot and RAUC's booted bootname.
 * A null `bootId` stands for a stored entry that could not be read.
 */
export type OsRecordedBoot = {
	readonly bootId: string | null;
	readonly bootname: string | null;
};

/**
 * What a settled `unsafe` record is re-proven from. `snapshot` is RAUC's
 * answer once no writer is left (`observeOsWriter` read `quiet`); `rootSlots`
 * is the slot document read after it; `origin` is what the attempt recorded
 * about the slots right before RAUC could touch the target.
 */
export type OsStageUnsafeEvidence = {
	readonly snapshot: RaucStageSnapshot;
	readonly rootSlots: readonly RootSlotStatus[];
	readonly stagedReceiptPresent: boolean;
	readonly activationArmed: boolean;
	readonly intentPresent: boolean;
	readonly origin: OsAttemptOrigin | null | "unreadable";
	/** This device's own boot history, oldest first. */
	readonly recordedBoots: readonly OsRecordedBoot[];
};

/** A boot ID as the kernel (with dashes) and the journal (without) spell it. */
function sameBoot(left: string, right: string): boolean {
	const plain = (id: string) => id.replaceAll("-", "").toLowerCase();
	return plain(left) === plain(right);
}

/**
 * Whether the origin's boot is this device's: the boot running now, or one
 * this device recorded. A boot since then that ran from another slot means
 * the layout only looks unchanged. A boot ID the device never recorded proves
 * nothing, so the record stays; so does any entry since the origin that could
 * not be read or names no slot, since it may have been a boot from the other.
 */
function originBootBlocker(
	evidence: OsStageUnsafeEvidence,
	origin: OsAttemptOrigin,
): OsStageUnsafeBlocker | null {
	if (sameBoot(origin.bootId, evidence.snapshot.bootId)) return null;
	const boots = evidence.recordedBoots;
	const first = boots.findIndex(
		(boot) => boot.bootId !== null && sameBoot(boot.bootId, origin.bootId),
	);
	if (first < 0) return "origin-unknown";
	const bootname = evidence.rootSlots.find(
		(slot) => slot.name === origin.bootedSlot,
	)?.bootname;
	if (!bootname) return "origin-unknown";
	const since = boots.slice(first);
	if (
		since.some((boot) => boot.bootname !== null && boot.bootname !== bootname)
	)
		return "booted-slot-changed";
	// The origin names its own slot and the snapshot names this boot's.
	return since.some(
		({ bootId, bootname }) =>
			bootId === null ||
			(bootname === null &&
				!sameBoot(bootId, origin.bootId) &&
				!sameBoot(bootId, evidence.snapshot.bootId)),
	)
		? "origin-unknown"
		: null;
}

/**
 * Whether the slot document and the RAUC snapshot describe the same layout:
 * the same booted and other slot and the same boot primary. Two reads that
 * disagree prove nothing, so the caller treats them as unreadable.
 */
export function osUnsafeEvidenceConsistent(
	snapshot: RaucStageSnapshot,
	rootSlots: readonly RootSlotStatus[],
): boolean {
	const booted = rootSlots.filter((slot) => slot.state === "booted");
	const others = rootSlots.filter((slot) => slot.state !== "booted");
	const [current] = booted;
	const [other] = others;
	if (rootSlots.length !== 2 || !current || !other || booted.length !== 1)
		return false;
	return (
		current.name === snapshot.bootedSlot &&
		other.name === snapshot.targetSlot &&
		current.primary === (snapshot.bootPrimary === current.name) &&
		other.primary === (snapshot.bootPrimary === other.name)
	);
}

/**
 * The re-proof for a settled `unsafe` record (no attempt live, no writer
 * left). Every image's system.conf sets `activate-installed=false`, and RAUC
 * marks the target non-bootable before it writes the first byte and leaves it
 * so after the install; only `mark-active other` (the activation hook, which
 * also makes it primary) or slot sync's final `mark-good other` (a mirror of
 * the booted image, never staged while an OS record is failed) marks it good
 * again. So once the booted slot is RAUC's boot primary and is the slot the
 * attempt started from, the other slot is either `bad` (the attempt began
 * writing it; it cannot boot) or `good` (the attempt never got that far, as
 * when the download drops while the bundle is still being mounted). A good
 * other slot must also carry a known version that is not the candidate's,
 * so a completed stage under any other configuration still stays unsafe.
 *
 * Without an origin for this very attempt, taken on a boot this device knows,
 * the record stays: the slot it started from cannot be shown, and a restart
 * into the other slot in between would otherwise look like an untouched
 * layout. A good other slot under a candidate key without a manifest
 * version stays too: nothing shows it holds something else.
 */
export function osStageUnsafeRecordBlocker(
	evidence: OsStageUnsafeEvidence,
	record: { readonly attemptId?: string | undefined },
	candidateVersion: string,
): OsStageUnsafeBlocker | null {
	const { snapshot, origin } = evidence;
	if (evidence.intentPresent) return "attempt-intent";
	if (evidence.stagedReceiptPresent) return "staged-receipt";
	if (evidence.activationArmed || snapshot.activationArmed)
		return "activation-armed";
	if (!snapshot.bootedHealthy) return "boot-unproven";
	if (snapshot.bootPrimary !== snapshot.bootedSlot)
		return "other-slot-next-boot";
	if (
		origin === null ||
		origin === "unreadable" ||
		record.attemptId === undefined ||
		origin.attemptId !== record.attemptId
	)
		return "origin-unknown";
	if (
		origin.bootedSlot !== snapshot.bootedSlot ||
		origin.targetSlot !== snapshot.targetSlot
	)
		return "booted-slot-changed";
	const bootBlocker = originBootBlocker(evidence, origin);
	if (bootBlocker) return bootBlocker;
	const rootfs = evidence.rootSlots;
	const booted = rootfs.filter((slot) => slot.state === "booted");
	const others = rootfs.filter((slot) => slot.state !== "booted");
	const [current] = booted;
	const [other] = others;
	if (
		rootfs.length !== 2 ||
		booted.length !== 1 ||
		others.length !== 1 ||
		current?.bootStatus !== "good" ||
		other?.state !== "inactive" ||
		!snapshot.targetInactive
	)
		return "slots-unexpected";
	if (other.bootStatus === "bad") return null;
	if (other.bootStatus !== "good" || !other.version) return "slots-unexpected";
	// Without the candidate's own version a good other slot cannot be shown
	// to hold something else.
	if (!OS_VERSION_PATTERN.test(candidateVersion)) return "candidate-unknown";
	if (other.version === candidateVersion) return "other-slot-holds-candidate";
	return null;
}
