/*
  WHICH LINK LIST THE SENDER WORKS WITH.

  A radio is moved on purpose only while the sender's delivery report describes
  the bond CeraUI published last. The report names no list, so this module keeps
  the evidence:
  - a started stream: the session's adoption check says which list the sender
    took, and this repeats it;
  - a restored stream, whose session checks only marked lists, and the list any
    session starts with: a report sampled after the reload was delivered (or the
    session began) that shows exactly the published links.

  A list that was written, queued or is being written and has no such evidence
  is pending. Nothing here changes a list or signals the sender, and nothing
  that publishes reads it.
*/

import { monotonicMs } from "../../helpers/monotonic-clock.ts";

export type ListRow = Readonly<{ iface: string; ip: string }>;

/** The part of a sender report this needs. */
export type ListReport = Readonly<{
	/** CLOCK_MONOTONIC ms. */
	sampledMs: number;
	links: readonly Readonly<{
		iface?: string | null | undefined;
		ip?: string | null | undefined;
	}>[];
}>;

export type ListAdoption = Readonly<{
	/** When the sender had the last published list (CLOCK_MONOTONIC ms). */
	adoptedMs: number | null;
	/** A list is written or queued that the sender is not known to have. */
	pending: boolean;
}>;

type ListSession = {
	readonly generation: number;
	readonly checked: boolean;
	/** The rows of the list on disk, undefined while none is known. */
	rows: ReadonlySet<string> | undefined;
	/** The first list: no check ever ran for it. */
	first: boolean;
	/** A report sampled after this may prove the list. */
	provableFrom: number | undefined;
	adoptedMs: number | null;
	queued: number;
};

let now: () => number | undefined = readMonotonic;
let session: ListSession | undefined;
/** Counts lists, across sessions, so a late result never fits a newer one. */
let sequence = 0;

function readMonotonic(): number | undefined {
	try {
		return monotonicMs();
	} catch {
		return undefined;
	}
}

const rowKey = (iface: string, ip: string) => JSON.stringify([iface, ip]);
const rowsOf = (rows: readonly ListRow[]) =>
	new Set(rows.map((r) => rowKey(r.iface, r.ip)));

function sameRows(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	return a.size === b.size && [...a].every((key) => b.has(key));
}

/**
 * A session starts following the networks; its sender was launched with, or
 * still holds, `rows`. `checked`: the session checks that each later list is
 * adopted.
 */
export function beginListSession(
	generation: number,
	options: {
		readonly checked: boolean;
		readonly rows: readonly ListRow[] | undefined;
	},
): void {
	sequence++;
	session = {
		generation,
		checked: options.checked,
		rows: options.rows && rowsOf(options.rows),
		first: true,
		provableFrom: now(),
		adoptedMs: null,
		queued: 0,
	};
}

export function endListSession(generation: number): void {
	if (session?.generation === generation) session = undefined;
}

/** A refresh of the list is queued or running, until the release is called. */
export function noteListQueued(): () => void {
	const own = session;
	if (own === undefined) return () => undefined;
	own.queued++;
	let open = true;
	return () => {
		if (!open) return;
		open = false;
		own.queued--;
	};
}

/** A list reached disk; `changed`: the sender is owed a reload for it. */
export function noteListLanded(
	rows: readonly ListRow[],
	changed: boolean,
): void {
	if (session === undefined) return;
	const next = rowsOf(rows);
	if (!changed && session.rows !== undefined && sameRows(next, session.rows))
		return;
	sequence++;
	session.rows = next;
	session.first = false;
	session.provableFrom = undefined;
	session.adoptedMs = null;
}

/** The list a reload delivered from here on is about. */
export function listSequence(): number {
	return sequence;
}

/** The sender got the reload signal for the list of `seq`. */
export function noteListDelivered(seq: number): void {
	if (session === undefined || seq !== sequence) return;
	session.provableFrom ??= now();
}

/** The session's adoption check saw the sender take the list of `seq`. */
export function noteListAdopted(seq: number): void {
	if (session === undefined || seq !== sequence) return;
	session.adoptedMs ??= now() ?? null;
}

function shows(report: ListReport, rows: ReadonlySet<string>): boolean {
	const shown = new Set<string>();
	for (const { iface, ip } of report.links) {
		if (!iface || !ip) return false;
		shown.add(rowKey(iface, ip));
	}
	return shown.size === report.links.length && sameRows(shown, rows);
}

/** Where the last published list stands, with the newest sender report. */
export function listAdoption(report: ListReport | undefined): ListAdoption {
	if (session === undefined) return { adoptedMs: null, pending: true };
	if (
		session.adoptedMs === null &&
		(session.first || !session.checked) &&
		session.provableFrom !== undefined &&
		session.rows !== undefined &&
		report !== undefined &&
		report.sampledMs > session.provableFrom &&
		shows(report, session.rows)
	)
		session.adoptedMs = session.provableFrom;
	return {
		adoptedMs: session.adoptedMs,
		pending: session.adoptedMs === null || session.queued > 0,
	};
}

/** Test-only: forget the session; `clock` replaces CLOCK_MONOTONIC. */
export function resetListAdoptionForTest(
	clock: (() => number | undefined) | null = null,
): void {
	now = clock ?? readMonotonic;
	session = undefined;
	sequence = 0;
}
