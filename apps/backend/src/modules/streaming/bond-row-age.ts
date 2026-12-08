/*
  HOW LONG THE SENDER HAS HELD EACH BOND ROW.

  The live bond's carrier rule (`streamloop/srtla-ip-preparation.ts`) counts a
  link as a backup for a Wi-Fi radio that lost its access point only when the
  sender reports that link registered. A report describes the sockets the
  sender held when it was made, so right after a link returns to the list it
  can still describe the socket the link had before it left. This record says
  since when each row has been in every IP list that reached the sender. A row
  is its interface, its address and its link id: the sender keeps a link's
  socket across a reload only while all three stay the same, so another device
  under the same interface name and address is a new row.

  It is stamped in the writer's own settlement (`publishSrtlaBond`'s
  `onSettled`), so it follows publication order for every caller and for the
  writer's own republications after a failed or stuck write, and it uses the
  rows actually written and the time they settled, on a monotonic clock. A
  publication whose IP list did not reach disk changes nothing: the sender is
  still reading the previous list.

  Two things restart an age without the row leaving a list. A write that may
  or may not have reached disk (failed, timed out, refused after its IP list
  landed) leaves the list in doubt, and the next written list restarts every
  row. A write refused before its IP list was renamed leaves the sender's
  list as it was, so only the rows whose own netdev changed start over: a
  refusal for another reason (a roaming move whose evidence aged) has
  replaced no socket.

  No imports beyond the bond entry type: srtla writes this, the preparation
  reads it.
*/
import type { BondEntry } from "./bind-map.ts";

let clock: () => number = () => performance.now();
const heldSince = new Map<string, number>();
// A publication whose IP list did not reach disk (failed, timed out, possibly
// still landing late): until the next one that does, what the sender reads is
// in doubt.
let inDoubt = false;

export const bondRowKey = (entry: Pick<BondEntry, "iface" | "ip" | "linkId">) =>
	`${entry.iface} ${entry.ip} ${entry.linkId ?? ""}`;

/** Monotonic milliseconds, the clock every age is measured on. */
export function bondRowClock(): number {
	return clock();
}

/** A publication's IP list did not reach disk; the next written one restarts every age. */
export function noteBondRowsInDoubt(): void {
	inDoubt = true;
}

/**
 * These rows' netdevs changed under them while the list on disk stayed as it
 * was. The sender's socket for each is not the one its age was counted for, so
 * the age starts over with the next written list that carries the row.
 */
export function noteBondRowsReplaced(
	entries: readonly Pick<BondEntry, "iface" | "ip" | "linkId">[],
): void {
	for (const entry of entries) heldSince.delete(bondRowKey(entry));
}

/**
 * An IP list with these rows reached the sender now. Every row's age starts
 * over when `restart` asks for it (the writer's own republication) or when an
 * earlier publication left the list in doubt, whichever caller repairs it.
 */
export function noteBondRowsWritten(
	entries: readonly BondEntry[],
	options: { readonly restart?: boolean } = {},
): void {
	const at = clock();
	if (options.restart || inDoubt) heldSince.clear();
	inDoubt = false;
	const keys = new Set(entries.map(bondRowKey));
	for (const key of [...heldSince.keys()])
		if (!keys.has(key)) heldSince.delete(key);
	for (const key of keys) if (!heldSince.has(key)) heldSince.set(key, at);
}

/** Since when `entry` has been in every IP list the sender read, if it is. */
export function bondRowHeldSince(
	entry: Pick<BondEntry, "iface" | "ip" | "linkId">,
): number | undefined {
	return heldSince.get(bondRowKey(entry));
}

export function resetBondRowAgesForTest(): void {
	heldSince.clear();
	inDoubt = false;
	clock = () => performance.now();
}

export function setBondRowClockForTest(fn: (() => number) | null): void {
	clock = fn ?? (() => performance.now());
}
