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

import { writeFileAtomicSync } from "../../helpers/config-loader.ts";

/*
  THE WRITER SIDE OF ADR-003 — effectful half.

  ADR-003 §5.1 fixes five rules and every one of them is load-bearing:

    1. each file is written to a UNIQUE temp sibling (`<target>.<pid>.<n>.tmp`),
       fsync-ed, then `rename(2)`-d into place — so a reader never sees a torn
       write, and two writers cannot clobber one temp;
    2. `BIND_IPS_FILE` is published FIRST, because the sidecar names the digest
       of the exact bytes that rename committed;
    3. THE SIDECAR RENAME IS THE COMMIT POINT — the mapping does not exist until
       it lands;
    4. `SIGHUP` comes last, after both renames (the caller's job);
    5. at startup BOTH files are republished BEFORE the sender is spawned.

  The window between renames — new IP bytes against an old sidecar — is real,
  named, and absorbed by the reader's bounded retry. The guarantee runs one way
  only: a reader seeing the NEW sidecar is guaranteed the content it names is on
  disk. We do not claim the converse, and we do not pretend the window is absent.

  PERMISSIONS ARE PART OF THE CONTRACT. §5.3 makes the reader REFUSE a sidecar
  that is a symlink, is not a regular file, or is group- or world-writable — the
  mapping decides where device traffic egresses. So the sidecar is created 0600
  and its temp sibling is too, or the very first read answers `unreadable`.
*/

import { createHash } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import { logger } from "../../helpers/logger.ts";
import {
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../network/interface-effect.ts";
import {
	type BondEntry,
	buildBindMapDocument,
	isMappableEntry,
	renderIpsFile,
	sameMapping,
} from "./bind-map.ts";
import { observeSafely, reservePublication } from "./continuity-observer.ts";

/** Why a publication could not put a usable mapping on disk. */
export type BindMapPublishFailure =
	| "unmappable"
	| "ips_write_failed"
	| "sidecar_write_failed"
	/** A later caller replaced this launch's submission before it ran. */
	| "superseded"
	/** The write did not settle before its deadline; the writer has moved on. */
	| "timed_out";

export type BindMapPublication =
	| {
			readonly ok: true;
			readonly generation: number;
			readonly ipsFileSha256?: string;
			readonly changed: boolean;
			readonly sidecarPath: string;
	  }
	| {
			readonly ok: false;
			readonly reason: BindMapPublishFailure;
			readonly changed: boolean;
			/** The IP list's rename landed before the publication gave up (a
			 * `timed_out` whose sidecar write had not settled): the list on disk is
			 * this snapshot's, although no reload was requested for it. */
			readonly ipListLanded?: boolean;
	  };

/** Where a settled publication came from. */
export interface BindMapPublicationOrigin {
	/** True for a republication the writer started itself, with no caller
	 * waiting on it: after a timeout or after a late effect of an abandoned write.
	 * Nobody else will request the reload such a publication may owe. */
	readonly republished: boolean;
	/** Uncertainty about either file at dispatch. A publication cannot repair
	 * an overwrite that was discovered after it started. */
	readonly uncertaintyEpoch: number;
}

export interface BindMapWriterDeps {
	readonly ipsFile: string;
	readonly sidecarFile: string;
	readonly writeFile: (
		path: string,
		contents: string,
		target?: string,
	) => Promise<void>;
	readonly renameFile: (from: string, to: string) => Promise<void>;
	readonly removeFile: (path: string) => Promise<void>;
	readonly reserve?: typeof reservePublication;
	/** How long one publication may take before it is abandoned. */
	readonly deadlineMs?: number;
	/** Pauses between the writer's own retries while the newest snapshot is not
	 * on disk; the last one repeats. Defaults to `BIND_MAP_RETRY_DELAYS_MS`. */
	readonly retryDelaysMs?: readonly number[];
	/** Revalidate captured source authority inside the serialized writer. */
	readonly prepareEntries?: (
		entries: readonly BondEntry[],
	) => Promise<readonly BondEntry[]>;
	/** Same row bytes may now describe a replacement kernel device. */
	readonly netdevReplaced?: (entries: readonly BondEntry[]) => boolean;
	/**
	 * Runs inside the serialized writer, once per publication that ran or timed
	 * out, in execution order and before any caller sees its receipt. The
	 * entries are the snapshot that was submitted, never a superseded caller's
	 * rows; on a failure receipt they may not be on disk.
	 */
	readonly onSettled?: (
		entries: readonly BondEntry[],
		publication: BindMapPublication,
		origin: BindMapPublicationOrigin,
	) => void;
	/**
	 * Called when a republication the writer started itself finds a captured
	 * netdev replaced: no caller waits to reread, so its owner does.
	 */
	readonly onReplaced?: () => void;
	/**
	 * Holds every mapped adapter before either new file is visible. It gets the
	 * generation the sidecar will carry; a failure only costs the proof.
	 */
	readonly captureAdapterProof?: (
		generation: number,
		entries: readonly BondEntry[],
	) => Promise<void>;
}

/**
 * One publication normally takes a few fsyncs. A write that has not settled
 * after this long is treated as stuck: stream start and every later
 * publication wait behind it otherwise.
 */
export const BIND_MAP_PUBLICATION_DEADLINE_MS = 10_000;

/**
 * How long a publication waits for the adapter capture. A capture still
 * running then is left behind: a stalled proof costs the verified link
 * classes, never the publication or the writer's retries queued behind it.
 * Capped at a quarter of the publication deadline.
 */
export const ADAPTER_CAPTURE_BUDGET_MS = 2_000;

/**
 * While the newest snapshot is not on disk (a timeout, a failed write, or a
 * late effect of an abandoned write), the writer republishes it on this
 * schedule until one publication lands or a newer submission supersedes it.
 * The last pause repeats. The first republication after a timeout or a late
 * effect runs at once instead: a single stuck operation is the common case.
 */
export const BIND_MAP_RETRY_DELAYS_MS: readonly number[] = [
	2_000, 5_000, 15_000, 60_000,
];

/**
 * Abandoned attempts whose file operations have not settled yet. Up to this
 * many may still be outstanding while a new attempt starts, so one stuck
 * operation does not stall stream start; beyond it, new file I/O waits until
 * one settles instead of piling more blocked operations onto hung storage.
 */
const MAX_UNSETTLED_ABANDONED = 1;

/** Why the files on disk may not hold the newest snapshot. */
export type BindMapStaleReason =
	| BindMapPublishFailure
	| "late_effect"
	| "error";

/** Whether the files on disk hold the newest submitted snapshot. */
export interface BindMapPublicationHealth {
	/** True while the newest snapshot is not known to be on disk. */
	readonly stale: boolean;
	/** `Date.now()` when the current stale period began. */
	readonly staleSinceMs?: number;
	/** Failed or timed-out attempts in the current stale period. */
	readonly failures: number;
	readonly lastFailure?: BindMapStaleReason;
	/** A retry is waiting on its backoff timer. */
	readonly retryScheduled: boolean;
	/** Abandoned attempts whose file operations have not settled. */
	readonly abandonedUnsettled: number;
}

/**
 * Write + fsync + close. `Bun.write` is deliberately NOT used here: it does not
 * fsync, and an unsynced rename can leave an empty file behind a power cut on
 * the very device this exists for.
 */
async function writeFileSynced(
	path: string,
	contents: string,
	target?: string,
): Promise<void> {
	writeFileAtomicSync(path, contents, {
		mode: 0o600,
		permissionSource: target,
	});
}

export function defaultBindMapWriterDeps(
	ipsFile: string,
	sidecarFile: string,
): BindMapWriterDeps {
	return {
		ipsFile,
		sidecarFile,
		writeFile: writeFileSynced,
		renameFile: async (from, to) => {
			await rename(from, to);
			const directory = await open(dirname(to), "r");
			try {
				await directory.sync();
			} finally {
				await directory.close();
			}
		},
		removeFile: (path) => unlink(path),
		reserve: reservePublication,
	};
}

/** Derive the sidecar path from the ips-file path when none is configured. */
export function defaultSidecarPath(ipsFile: string): string {
	return `${ipsFile}.bindmap.json`;
}

/**
 * Writer-session state. `generation` is monotonic per WRITER PROCESS lifetime
 * and restarts at 1 only with a new supervised sender lifetime. Changed mappings
 * advance it even when IP bytes are identical. A consecutive successful no-op
 * retains its identity: a fresh generation cannot be silently published without
 * reloading the sender. Failed/uncertain publications invalidate that no-op cache.
 *
 * Publications run one at a time. Ordinary updates share one pending slot.
 * CLAT withdrawals retain FIFO slots before later admissions. A newer ordinary
 * submission replaces the waiting ordinary snapshot (latest wins) and the
 * replaced callers resolve with the receipt of the publication that replaced
 * them. A flapping link therefore costs two publications, not one per event.
 * The writer's own retries use the same queue; they are never a second one.
 *
 * A generation handed to the adapter capture is reserved: a publication that
 * fails after the capture never hands the same number to another map.
 */
let generation = 0;
let reservedGeneration = 0;
let tempCounter = 0;
/** Bumped by a reset; work from an older session never touches state again. */
let session = 0;
/** Bumped whenever reuse is invalidated; an attempt that started under an older
 * epoch may not re-establish reuse when it completes. */
let reuseEpoch = 0;
/** A timeout or late effect left the files in an unknown state: the next
 * publication that lands must report `changed`, whatever it replaces. */
let diskUncertain = false;
/** Bumped whenever the disk becomes uncertain. Only an attempt that started
 * after the latest bump can prove the disk holds what it wrote: a late rename
 * may have landed in the middle of an earlier one. */
let uncertainEpoch = 0;

/** A rename left the IP contents unknown, or a retry is owed despite known
 * contents. A publication that lands clears both even if its sidecar fails. */
let ipListUncertainty: "rename" | "retry" | undefined;
/** Bumped only when the IP list becomes uncertain, so a sidecar-only late
 * effect cannot stop a publication that landed its IP list from clearing it. */
let ipUncertainEpoch = 0;

/** A sidecar-only late effect leaves the IP list's state alone. */
function markDiskUncertain(
	ipList: false | "rename" | "retry" = "rename",
): void {
	diskUncertain = true;
	if (ipList) {
		ipListUncertainty = ipList;
		ipUncertainEpoch += 1;
	}
	uncertainEpoch += 1;
}

/** Abandoned attempts whose IP-list rename was issued and has not settled: it
 * may still land over whatever a later publication put on disk. */
let uncertainIpRenames = 0;
/** A live rename has been issued, but settlement has not installed its bond. */
let liveIpRename = false;

/**
 * True while the IP list on disk may not be the one the last settled
 * publication reports: a timeout or late effect is not repaired yet, an IP
 * rename failed without telling whether it landed (the directory sync after
 * `rename(2)`), or an abandoned IP rename is still outstanding. A reload
 * signalled now could make the sender read a list nobody checked. Reloads also
 * wait until a retry pays the reload owed after a timeout with known contents.
 * A new sender may use those contents but waits for every dispatched IP rename
 * to be accounted for in the published bond.
 */
export function isBindMapIpListUncertain(
	purpose: "reload" | "spawn" = "reload",
): boolean {
	return (
		uncertainIpRenames > 0 ||
		ipListUncertainty === "rename" ||
		(purpose === "spawn" ? liveIpRename : ipListUncertainty === "retry")
	);
}

/* Reloads owed to the sender whatever the next list holds, and the last one paid. */
let reloadOwed = 0;
let reloadPaid = 0;

/**
 * The sender must reload with the next IP list that reaches disk, even one
 * identical to the last: its rows' netdevs changed under the published files.
 * Independent of reuse and of the sidecar, so an unmappable list owes it too.
 */
export function oweBindMapReload(): void {
	reloadOwed += 1;
}
let lastPublished: readonly BondEntry[] | undefined;
let lastSuccessful:
	| {
			readonly entries: readonly BondEntry[];
			readonly generation: number;
			readonly digest: string;
			readonly ipsFile: string;
			readonly sidecarFile: string;
	  }
	| undefined;

interface Snapshot {
	entries: readonly BondEntry[];
	readonly deps: BindMapWriterDeps;
	/** The netdevs the caller captured with these rows; checked at every rename. */
	readonly current?: InterfaceCheck;
}

type Waiter = ReturnType<typeof Promise.withResolvers<BindMapPublication>>;

interface Submission {
	snapshot: Snapshot;
	waiters: Waiter[];
	/** A removal must reach disk before any subsequent admission. */
	readonly withdrawal: boolean;
	/** Answers the waiters while new file I/O is held back (see `blocked`). */
	waitTimer?: ReturnType<typeof setTimeout> | undefined;
}

interface Attempt {
	readonly session: number;
	readonly reuseEpoch: number;
	readonly uncertainEpoch: number;
	readonly ipUncertainEpoch: number;
	abandoned: boolean;
	/** An effect (rename/unlink) settled after abandonment: it may have landed. */
	lateEffect: boolean;
	/** An effect of this attempt landed on disk. */
	landed?: boolean;
	/** The IP-list rename: issued and unsettled, landed, or failed (a failed one
	 * may still have landed: the default rename syncs the directory after it). */
	ipsRename?: "pending" | "landed" | "failed";
	/** Counted in `uncertainIpRenames` until its IP rename settles. */
	ipsRenameUncertain?: boolean;
	/** Its late IP rename already asked for the repair (`settleIpRename`). */
	lateRepairRequested?: boolean;
	/** This live attempt's IP list landed: settlement makes it the known list. */
	ipListWritten?: boolean;
}

interface StaleState {
	readonly since: number;
	failures: number;
	reason: BindMapStaleReason;
	/** Backoff steps already taken in this stale period. */
	backoff: number;
	/** Immediate retry used since the last successful overlapped publication. */
	immediateUsed: boolean;
}

/** A live attempt is in flight. */
let running = false;
let abandonedUnsettled = 0;
let pending: Submission[] = [];
let newest: Snapshot | undefined;
let stale: StaleState | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let idleWaiters: (() => void)[] = [];

const snapshotMapping = (entries: readonly BondEntry[]) =>
	Object.freeze(entries.map((entry) => Object.freeze({ ...entry })));

const deadlineOf = (deps: BindMapWriterDeps) =>
	deps.deadlineMs ?? BIND_MAP_PUBLICATION_DEADLINE_MS;

/** New file I/O waits while too many abandoned attempts are still outstanding. */
const blocked = () => abandonedUnsettled > MAX_UNSETTLED_ABANDONED;

function cancelRetry(): void {
	if (retryTimer !== undefined) clearTimeout(retryTimer);
	retryTimer = undefined;
}

/** Drop the writer session (test isolation). Never call from production code. */
export function resetBindMapWriter(): void {
	session += 1;
	generation = 0;
	reservedGeneration = 0;
	tempCounter = 0;
	diskUncertain = false;
	ipListUncertainty = undefined;
	uncertainEpoch = 0;
	ipUncertainEpoch = 0;
	reloadOwed = 0;
	reloadPaid = 0;
	uncertainIpRenames = 0;
	liveIpRename = false;
	lastPublished = undefined;
	lastSuccessful = undefined;
	running = false;
	abandonedUnsettled = 0;
	for (const submission of pending) clearTimeout(submission.waitTimer);
	pending = [];
	newest = undefined;
	stale = undefined;
	cancelRetry();
	const waiters = idleWaiters;
	idleWaiters = [];
	for (const resolve of waiters) resolve();
}

/** A failed delivery makes the last published identity uncertain. An attempt
 * already in flight cannot re-establish reuse when it completes. */
export function invalidateBindMapReuse(): void {
	reuseEpoch += 1;
	lastSuccessful = undefined;
}

/** The generation the last successful publication carried, or 0 if none. */
export function currentBindMapGeneration(): number {
	return generation;
}

/** Whether the files on disk hold the newest snapshot, and since when not. */
export function getBindMapPublicationHealth(): BindMapPublicationHealth {
	return stale === undefined
		? {
				stale: false,
				failures: 0,
				retryScheduled: false,
				abandonedUnsettled,
			}
		: {
				stale: true,
				staleSinceMs: stale.since,
				failures: stale.failures,
				lastFailure: stale.reason,
				retryScheduled: retryTimer !== undefined,
				abandonedUnsettled,
			};
}

/**
 * True when nothing is in flight or waiting and the files on disk are the last
 * publication (no stale state, no retry scheduled, no abandoned file operation
 * outstanding, disk state not in doubt). The live bond's carrier rule
 * judges survivors only then: during a retry, settlement order can still change
 * which rows the sender holds.
 */
export function isBindMapWriterSettled(): boolean {
	return (
		!running &&
		pending.length === 0 &&
		stale === undefined &&
		retryTimer === undefined &&
		// An abandoned attempt can still land a late rename over the newest list.
		abandonedUnsettled === 0 &&
		!diskUncertain
	);
}

/**
 * Resolves once no publication is in flight or waiting. A retry waiting on its
 * backoff timer, or an abandoned attempt's file operations, do not count.
 */
export function whenBindMapWriterIdle(): Promise<void> {
	if (!running && pending.length === 0) return Promise.resolve();
	return new Promise((resolve) => idleWaiters.push(resolve));
}

function tempPath(target: string): string {
	tempCounter += 1;
	return `${target}.${process.pid}.${tempCounter}.tmp`;
}

const isLive = (attempt: Attempt) =>
	!attempt.abandoned && attempt.session === session;

class AbandonedPublication extends Error {}

/** Run an effect that may land on disk; note it when it settles after abandonment. */
async function effect(attempt: Attempt, run: () => Promise<void>) {
	try {
		await run();
		attempt.landed = true;
	} finally {
		if (!isLive(attempt)) attempt.lateEffect = true;
	}
	if (!isLive(attempt)) throw new AbandonedPublication();
}

/** The attempt's IP rename settled. An abandoned one that landed puts a list
 * on disk that no settled publication describes. */
function settleIpRename(attempt: Attempt, landed: boolean): void {
	attempt.ipsRename = landed ? "landed" : "failed";
	const counted = attempt.ipsRenameUncertain === true;
	attempt.ipsRenameUncertain = false;
	if (attempt.session !== session) return;
	// A rejected rename may still have landed (the directory sync after
	// `rename(2)` failed), and an abandoned one that landed sits on top of
	// whatever was published since. Either way the list on disk is unknown, and
	// that is recorded before the pending count is released or the temp removed.
	if (!landed || counted) {
		markDiskUncertain();
		invalidateBindMapReuse();
	}
	if (!counted) return;
	uncertainIpRenames -= 1;
	// Ask for the repair now: the abandoned attempt's temp cleanup may never
	// return, and one outstanding attempt still leaves room for the retry.
	attempt.lateRepairRequested = true;
	logger.warn("bind-map: an abandoned IP-list rename settled late");
	noteFailure("late_effect");
	queueMicrotask(drain);
}

/**
 * A live publication whose IP list landed settles: it pays every reload owed so
 * far, including one owed while it was writing, and its list becomes the known
 * one. Runs in the same turn as `onSettled`, which installs the list's check,
 * so no reload can pass the previous check against this list in between.
 */
function settleWrittenList(
	attempt: Attempt,
	publication: BindMapPublication,
): BindMapPublication {
	if (!attempt.ipListWritten) return publication;
	const changed = publication.changed || reloadOwed !== reloadPaid;
	if (changed) reloadPaid = reloadOwed;
	// Unless a later uncertainty (a late rename) intervened.
	if (attempt.ipUncertainEpoch === ipUncertainEpoch)
		ipListUncertainty = undefined;
	return changed === publication.changed
		? publication
		: { ...publication, changed };
}

async function publishAtomically(
	deps: BindMapWriterDeps,
	attempt: Attempt,
	target: string,
	contents: string,
	current?: InterfaceCheck,
): Promise<void> {
	const ipList = target === deps.ipsFile;
	const temp = tempPath(target);
	await deps.writeFile(temp, contents, target);
	if (!isLive(attempt)) {
		// Woke after its deadline: the temp never reaches the target.
		await deps.removeFile(temp).catch(() => {
			// A temp left behind is harmless; nothing renames it.
		});
		throw new AbandonedPublication();
	}
	let renamed = false;
	try {
		// Checked in the rename's own turn, after the temp write.
		await effect(attempt, () =>
			interfaceEffect(current, async () => {
				if (ipList) {
					attempt.ipsRename = "pending";
					liveIpRename = true;
				}
				await deps.renameFile(temp, target);
				renamed = true;
			}),
		);
		if (ipList) settleIpRename(attempt, true);
	} catch (error) {
		if (ipList && attempt.ipsRename === "pending")
			settleIpRename(attempt, renamed);
		// Refused, failed or abandoned: no temp outlives its attempt.
		await deps.removeFile(temp).catch(() => {
			// A temp left behind is harmless; nothing renames it.
		});
		throw error;
	}
}

/**
 * Publish the IP list and its sidecar, in that order.
 *
 * `changed` answers "does the sender need a SIGHUP" and is true for a
 * MAPPING-ONLY change as well as an IP-list change — moving a link from one
 * interface to another leaves the IP bytes byte-identical, so a digest-only
 * comparison would silently skip the reload that is the entire point.
 *
 * A publication that has not settled by its deadline resolves as `timed_out`
 * with `changed: false` and is abandoned: it renames nothing more, and reuse is
 * cleared. Until the newest snapshot lands, the writer republishes it itself:
 * once at once, then on `BIND_MAP_RETRY_DELAYS_MS`, also after a failed write
 * and after a late effect of an abandoned write. Those republications owe the
 * reload (see `onSettled`); the first one that lands after an uncertain state
 * always reports `changed`. If a successful newest publication overlaps a
 * late effect, it earns one immediate repair without resetting the backoff.
 */
export function publishBondMapping(
	provided: readonly BondEntry[],
	deps: BindMapWriterDeps,
	current?: InterfaceCheck,
): Promise<BindMapPublication> {
	// Capture caller-owned rows at submission; compare writer state only at execution.
	const snapshot: Snapshot = {
		entries: snapshotMapping(provided),
		deps,
		...(current ? { current } : {}),
	};
	const waiter = Promise.withResolvers<BindMapPublication>();
	const withdrawal =
		newest?.entries.some(
			(entry) =>
				entry.clatGeneration !== undefined &&
				!snapshot.entries.some((next) => sameMapping([entry], [next])),
		) ?? false;
	newest = snapshot;
	// This submission is the retry now; a later failure schedules a fresh one.
	cancelRetry();
	submit(snapshot, waiter, withdrawal);
	return waiter.promise;
}

function submit(snapshot: Snapshot, waiter?: Waiter, withdrawal = false): void {
	const tail = pending.at(-1);
	// Pure updates can still coalesce. Once a removal has a queue slot, no later
	// admission can replace it, even if the IP bytes are unchanged.
	if (tail && !tail.withdrawal && !withdrawal) {
		tail.snapshot = snapshot;
		if (waiter) tail.waiters.push(waiter);
		if (blocked()) armWait(tail);
		return;
	}
	const submission: Submission = {
		snapshot,
		waiters: waiter ? [waiter] : [],
		withdrawal,
	};
	if (running || blocked() || pending.length > 0) {
		pending.push(submission);
		if (blocked()) armWait(submission);
	} else start(submission);
}

/**
 * While new file I/O is held back, answer a waiting submission's callers with
 * `timed_out` after one deadline. The submission itself keeps its slot and is
 * written once storage settles, as a writer-started republication.
 */
function armWait(submission: Submission): void {
	if (submission.waitTimer !== undefined || submission.waiters.length === 0)
		return;
	const { deps } = submission.snapshot;
	submission.waitTimer = setTimeout(() => {
		submission.waitTimer = undefined;
		if (!pending.includes(submission) || submission.waiters.length === 0)
			return;
		const publication = timedOut();
		notifySettled(submission, publication);
		const waiters = submission.waiters;
		submission.waiters = [];
		for (const waiter of waiters) waiter.resolve(publication);
		invalidateBindMapReuse();
		noteFailure("timed_out");
	}, deadlineOf(deps));
}

type Outcome =
	| { readonly publication: BindMapPublication }
	| { readonly error: unknown };

const timedOut = (ipListLanded = false): BindMapPublication => ({
	ok: false,
	reason: "timed_out",
	changed: false,
	...(ipListLanded ? { ipListLanded } : {}),
});

function start(submission: Submission): void {
	running = true;
	cancelRetry();
	if (submission.waitTimer !== undefined) clearTimeout(submission.waitTimer);
	submission.waitTimer = undefined;
	const { deps } = submission.snapshot;
	const attempt: Attempt = {
		session,
		reuseEpoch,
		uncertainEpoch,
		ipUncertainEpoch,
		abandoned: false,
		lateEffect: false,
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"timed_out">((resolve) => {
		timer = setTimeout(() => resolve("timed_out"), deadlineOf(deps));
	});
	const work = publishBondMappingSerial(submission.snapshot, attempt);
	const outcome: Promise<Outcome> = work.then(
		(publication) => ({ publication }),
		(error: unknown) => ({ error }),
	);
	void Promise.race([outcome, deadline]).then((result) => {
		clearTimeout(timer);
		if (attempt.session !== session) {
			finish(submission, result === "timed_out" ? undefined : result);
			return;
		}
		liveIpRename = false;
		if (result === "timed_out") {
			attempt.abandoned = true;
			abandonedUnsettled += 1;
			if (attempt.ipsRename === "pending") {
				attempt.ipsRenameUncertain = true;
				uncertainIpRenames += 1;
			}
			// A timeout before the IP rename cannot change the prior list. A
			// timeout after its rename can keep the landed list, unless a late
			// effect has put its contents in doubt in the meantime.
			const listKnown =
				(attempt.ipsRename === undefined && ipListUncertainty !== "rename") ||
				(attempt.ipsRename === "landed" &&
					attempt.ipUncertainEpoch === ipUncertainEpoch);
			markDiskUncertain(listKnown ? "retry" : "rename");
			invalidateBindMapReuse();
			logger.error("bind-map: publication did not settle before its deadline", {
				deadlineMs: deadlineOf(deps),
			});
			const publication = timedOut(attempt.ipsRename === "landed");
			notifySettled(submission, publication, attempt.uncertainEpoch);
			finish(submission, { publication });
			noteFailure("timed_out");
			void outcome.then(() => abandonedSettled(attempt));
		} else if ("publication" in result) {
			const publication = settleWrittenList(attempt, result.publication);
			notifySettled(submission, publication, attempt.uncertainEpoch);
			finish(submission, { publication });
			noteResult(submission.snapshot, publication, attempt);
		} else if (result.error instanceof InterfaceReplacedError) {
			// The caller rereads and publishes the netdev now holding the name;
			// republishing these rows would only fail the same check again.
			if (attempt.landed) {
				markDiskUncertain();
				invalidateBindMapReuse();
			}
			// Nothing current is left to republish until the reread submits again.
			if (newest === submission.snapshot) newest = undefined;
			if (submission.waiters.length === 0) {
				try {
					submission.snapshot.deps.onReplaced?.();
				} catch (error) {
					logger.error("bind-map: replacement observer failed", { error });
				}
			}
			finish(submission, result);
		} else {
			finish(submission, result);
			noteFailure("error");
		}
		running = false;
		drain();
	});
}

/** An abandoned attempt's file operations settled: its I/O slot is free again. */
function abandonedSettled(attempt: Attempt): void {
	if (attempt.session !== session) return;
	abandonedUnsettled -= 1;
	if (attempt.lateEffect && !attempt.lateRepairRequested) {
		// The abandoned write landed something after all: whatever it renamed may
		// now sit on top of a newer publication. Publish the newest snapshot again.
		// Its IP rename was settled (and repaired) already, so only the sidecar
		// can be affected here.
		logger.warn("bind-map: an abandoned publication landed late");
		markDiskUncertain(false);
		invalidateBindMapReuse();
		// Keep the existing stale period and its retry budget. Repeated late
		// effects must not turn slow storage into an immediate rewrite loop.
		noteFailure("late_effect");
	}
	drain();
}

function noteResult(
	snapshot: Snapshot,
	publication: BindMapPublication,
	attempt: Attempt,
): void {
	if (!publication.ok && publication.reason !== "unmappable") {
		noteFailure(publication.reason);
		return;
	}
	if (stale === undefined || snapshot !== newest) return;
	if (attempt.uncertainEpoch !== uncertainEpoch) {
		// Storage completed a successful publication, but an abandoned effect
		// overlapped it. Repair at once without resetting the backoff: repeated
		// timeouts alone must never replenish the immediate retry budget.
		if (publication.ok) stale.immediateUsed = false;
		return;
	}
	logger.info("bind-map: the published mapping is current again", {
		failures: stale.failures,
		staleForMs: Date.now() - stale.since,
	});
	stale = undefined;
	cancelRetry();
}

/** The newest snapshot is not (or no longer known to be) on disk. */
function noteFailure(reason: BindMapStaleReason): void {
	if (stale === undefined) {
		logger.error(
			"bind-map: the files on disk are stale; republishing the newest mapping until it lands",
			{ reason },
		);
		stale = {
			since: Date.now(),
			failures: 1,
			reason,
			backoff: 0,
			immediateUsed: false,
		};
		return;
	}
	stale.failures += 1;
	stale.reason = reason;
	logger.warn("bind-map: the published mapping is still stale", {
		reason,
		failures: stale.failures,
		staleForMs: Date.now() - stale.since,
	});
}

function notifySettled(
	submission: Submission,
	publication: BindMapPublication,
	uncertaintyEpoch = uncertainEpoch,
): void {
	try {
		submission.snapshot.deps.onSettled?.(
			submission.snapshot.entries,
			publication,
			{ republished: submission.waiters.length === 0, uncertaintyEpoch },
		);
	} catch (error) {
		logger.error("bind-map: publication observer failed", { error });
	}
}

function finish(submission: Submission, result: Outcome | undefined): void {
	for (const waiter of submission.waiters) {
		if (result === undefined) {
			waiter.resolve(timedOut());
		} else if ("publication" in result) {
			waiter.resolve(result.publication);
		} else {
			waiter.reject(result.error);
		}
	}
}

function drain(): void {
	if (running) return;
	if (pending.length > 0) {
		if (blocked()) {
			// Written once an abandoned attempt settles; its callers hear back sooner.
			for (const submission of pending) armWait(submission);
			return;
		}
		const next = pending.shift();
		if (next) start(next);
		return;
	}
	if (stale !== undefined && newest !== undefined) scheduleRetry();
	if (running || pending.length > 0) return;
	const waiters = idleWaiters;
	idleWaiters = [];
	for (const resolve of waiters) resolve();
}

/** Republish the newest snapshot: once at once after a timeout or late effect,
 * otherwise after the next backoff pause. One timer at most, never a loop. */
function scheduleRetry(): void {
	if (retryTimer !== undefined || stale === undefined || newest === undefined)
		return;
	const snapshot = newest;
	const immediate =
		!stale.immediateUsed &&
		(stale.reason === "timed_out" || stale.reason === "late_effect");
	if (immediate) {
		stale.immediateUsed = true;
		submit(snapshot);
		return;
	}
	const delays = snapshot.deps.retryDelaysMs ?? BIND_MAP_RETRY_DELAYS_MS;
	const delay = delays[Math.min(stale.backoff, delays.length - 1)] ?? 0;
	stale.backoff += 1;
	const owner = session;
	retryTimer = setTimeout(() => {
		retryTimer = undefined;
		if (owner !== session || stale === undefined || newest === undefined)
			return;
		if (running || pending.length > 0) return; // a newer run covers it
		logger.warn("bind-map: republishing the newest mapping", {
			failures: stale.failures,
			staleForMs: Date.now() - stale.since,
		});
		submit(newest);
	}, delay);
	retryTimer.unref?.();
}

async function publishBondMappingSerial(
	snapshot: Snapshot,
	attempt: Attempt,
): Promise<BindMapPublication> {
	const { deps } = snapshot;

	// Reserve before either publication. Failure is diagnostic only; publication keeps its normal authority.
	await observeSafely(() =>
		(deps.reserve ?? (async () => undefined))(
			Math.max(reservedGeneration, generation) + 1,
			createHash("sha256")
				.update(renderIpsFile(snapshot.entries), "utf8")
				.digest("hex"),
			snapshot.entries,
		),
	);

	// No cached translator authority may wait through another publication or the
	// observer's I/O. Failed revalidation removes that source from this write.
	if (deps.prepareEntries)
		snapshot.entries = snapshotMapping(
			await deps.prepareEntries(snapshot.entries),
		);
	if (!isLive(attempt)) throw new AbandonedPublication();
	const entries = snapshot.entries;
	const owed = reloadOwed;
	const netdevReplaced = deps.netdevReplaced?.(entries) === true;
	const ipsContent = renderIpsFile(entries),
		digest = createHash("sha256").update(ipsContent, "utf8").digest("hex"),
		mappable = entries.every(isMappableEntry),
		identical =
			!netdevReplaced &&
			!!lastSuccessful &&
			lastSuccessful.generation === generation &&
			lastSuccessful.digest === digest &&
			lastSuccessful.ipsFile === deps.ipsFile &&
			lastSuccessful.sidecarFile === deps.sidecarFile &&
			sameMapping(lastSuccessful.entries, entries),
		listChanged =
			owed !== reloadPaid ||
			netdevReplaced ||
			diskUncertain ||
			lastPublished === undefined ||
			!sameMapping(lastPublished, entries) ||
			(mappable && !identical);

	const { current } = snapshot;
	// The generation this publication's sidecar carries. A new one is reserved
	// before the capture, so an attempt that fails after it never reuses it.
	const nextGeneration = identical
		? generation
		: Math.max(reservedGeneration, generation) + 1;
	// A replaced netdev is refused where this writer checks it, at the IP-list
	// rename; the capture only skips it, so a failing write keeps its own outcome.
	if (mappable && deps.captureAdapterProof && current?.() !== false) {
		if (!identical) reservedGeneration = nextGeneration;
		// A hook that throws before it returns a promise costs the proof too.
		const captured = Promise.resolve()
			.then(() => deps.captureAdapterProof?.(nextGeneration, entries))
			.then(
				() => true,
				(error: unknown) => {
					logger.debug("bind-map: adapter proof unavailable", { error });
					return true;
				},
			);
		let budget: ReturnType<typeof setTimeout> | undefined;
		const settled = await Promise.race([
			captured,
			new Promise<false>((resolve) => {
				budget = setTimeout(
					() => resolve(false),
					Math.min(ADAPTER_CAPTURE_BUDGET_MS, deadlineOf(deps) / 4),
				);
			}),
		]);
		clearTimeout(budget);
		if (!settled)
			logger.debug("bind-map: adapter proof unavailable", {
				error: "capture timed out",
			});
		if (!isLive(attempt)) throw new AbandonedPublication();
	}
	try {
		await publishAtomically(deps, attempt, deps.ipsFile, ipsContent, current);
	} catch (error) {
		if (!isLive(attempt) || error instanceof InterfaceReplacedError)
			throw error;
		// A failed rename already marked the disk uncertain (settleIpRename).
		lastSuccessful = undefined;
		logger.error("bind-map: failed to publish the IP list", { error });
		return { ok: false, reason: "ips_write_failed", changed: false };
	}
	// The IP list is on disk; settlement pays the reloads owed and makes it
	// the known list (settleWrittenList).
	attempt.ipListWritten = true;
	const changed = listChanged;

	// The IP list is what the legacy path runs on, so it is published even when
	// the mapping cannot be: an undescribable link still carries traffic, it just
	// cannot be told apart from a same-IP twin.
	if (!mappable) {
		interfaceEffect(current, () => undefined);
		lastPublished = entries;
		lastSuccessful = undefined;
		await retireSidecar(deps, attempt);
		if (attempt.uncertainEpoch === uncertainEpoch) diskUncertain = false;
		return { ok: false, reason: "unmappable", changed };
	}

	generation = nextGeneration;
	const publishedGeneration = generation;
	const document = buildBindMapDocument(entries, publishedGeneration, digest);

	try {
		await publishAtomically(
			deps,
			attempt,
			deps.sidecarFile,
			JSON.stringify(document),
			current,
		);
	} catch (error) {
		if (!isLive(attempt)) throw error;
		if (error instanceof InterfaceReplacedError) {
			// The new IP list must not keep the previous sidecar beside it.
			await retireSidecar(deps, attempt);
			throw error;
		}
		logger.error("bind-map: failed to publish the sidecar", { error });
		lastPublished = entries;
		lastSuccessful = undefined;
		// A sidecar that survives its own failed republication describes bytes that
		// are no longer on disk, which the reader can only report as a hash
		// mismatch. Retiring it makes the state honest: `missing_file`.
		await retireSidecar(deps, attempt);
		// The sidecar stays stale and is retried; the IP list itself is known.
		return { ok: false, reason: "sidecar_write_failed", changed };
	}

	interfaceEffect(current, () => undefined);
	lastPublished = entries;
	if (attempt.uncertainEpoch === uncertainEpoch) diskUncertain = false;
	lastSuccessful =
		attempt.reuseEpoch === reuseEpoch
			? {
					entries: lastPublished,
					generation: publishedGeneration,
					digest,
					ipsFile: deps.ipsFile,
					sidecarFile: deps.sidecarFile,
				}
			: undefined;
	return {
		ok: true,
		generation: publishedGeneration,
		ipsFileSha256: digest,
		changed,
		sidecarPath: deps.sidecarFile,
	};
}

async function retireSidecar(
	deps: BindMapWriterDeps,
	attempt: Attempt,
): Promise<void> {
	try {
		await effect(attempt, () => deps.removeFile(deps.sidecarFile));
	} catch (error) {
		if (error instanceof AbandonedPublication) throw error;
		// Absent is the state we wanted; anything else is already logged above.
	}
}
