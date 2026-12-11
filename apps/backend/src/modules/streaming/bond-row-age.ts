/*
  HOW LONG THE SENDER HAS HELD EACH BOND ROW.

  The live bond's carrier rule (`streamloop/srtla-ip-preparation.ts`) counts a
  link as a backup for a Wi-Fi radio that lost its access point only when the
  sender reports that link registered. A report describes the sockets the
  sender held when it was made, so right after a link returns to the list it
  can still describe the socket the link had before it left. This record says
  since when each row has been in every IP list that reached the sender. A row
  is its interface, address, link id and the netdev that held them. The local
  record alone does not say when the sender applied the publication.

  It is stamped in the writer's own settlement (`publishSrtlaBond`'s
  `onSettled`), so it follows publication order for every caller and for the
  writer's own republications after a failed or stuck write, and it uses the
  rows actually written and the time they settled, on a monotonic clock. A
  publication whose IP list did not reach disk changes nothing: the sender is
  still reading the previous list.

  A sender with applied-map evidence must name a known publication from this
  writer lifetime that is at least as recent as the row's first publication.
*/
import type { AppliedBindMap } from "@ceraui/srtla-send/control";
import type { BondEntry } from "./bind-map.ts";

export type BondRowNetdev = Readonly<{
	current: () => boolean;
	ifindex: string | undefined;
}>;

type BondRowStamp = Readonly<{
	since: number;
	generation: number | undefined;
	netdev: BondRowNetdev | undefined;
	/** When the ifindex cannot distinguish the sockets, require a birth
	 * under the replacement's map. Null waits for the first usable map. */
	minimumBirthMap: number | null | undefined;
}>;

let clock: () => number = () => performance.now();
const stamps = new Map<string, BondRowStamp>();
// A sender can skip publications, including ones that omit this interface.
// Keep the kernel witness and highest observed ifindex per name across those
// writes. A lower or repeated index might still belong to an older socket.
const netdevHistory = new Map<
	string,
	{
		netdev: BondRowNetdev;
		highestIfindex: number | null;
		minimumBirthMap: number | null | undefined;
	}
>();
// Only recent successful receipts can corroborate an applied identity. If
// the sender falls this far behind, wait for a map that can still be checked.
const MAX_KNOWN_LISTS = 64;
const knownLists = new Map<number, string>();
let lastUncertaintyEpoch: number | undefined;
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
 * An IP list with these rows reached the sender now. Every row's age starts
 * over when `restart` asks for it (the writer's own republication) or when an
 * earlier publication left the list in doubt, whichever caller repairs it.
 */
export function noteBondRowsWritten(
	entries: readonly BondEntry[],
	options: {
		readonly restart?: boolean;
		readonly uncertaintyEpoch?: number;
		readonly publication?: AppliedBindMap;
		readonly netdev?:
			| ((entry: BondEntry) => BondRowNetdev | undefined)
			| undefined;
	} = {},
): void {
	const at = clock();
	const { uncertaintyEpoch, publication, netdev } = options;
	const repaired =
		uncertaintyEpoch !== undefined && lastUncertaintyEpoch !== uncertaintyEpoch;
	const restart = options.restart || inDoubt || repaired;
	if (uncertaintyEpoch !== undefined) lastUncertaintyEpoch = uncertaintyEpoch;
	inDoubt = false;
	if (publication !== undefined) {
		knownLists.set(publication.generation, publication.ips_file_sha256);
		if (knownLists.size > MAX_KNOWN_LISTS) {
			const oldest = knownLists.keys().next();
			if (!oldest.done) knownLists.delete(oldest.value);
		}
	}
	const keys = new Set(entries.map(bondRowKey));
	for (const key of stamps.keys()) if (!keys.has(key)) stamps.delete(key);
	for (const entry of entries) {
		const key = bondRowKey(entry);
		const prior = stamps.get(key);
		const history = netdevHistory.get(entry.iface);
		const replaced = history?.netdev.current() === false;
		const keep = prior !== undefined && !replaced && !restart;
		const witness = netdev?.(entry) ?? (replaced ? undefined : history?.netdev);
		const ifindex =
			witness?.ifindex === undefined ? null : Number(witness.ifindex);
		const highest = history?.highestIfindex;
		let minimumBirthMap = history?.minimumBirthMap;
		if (replaced) {
			minimumBirthMap =
				ifindex === null ||
				highest === null ||
				(highest !== undefined && ifindex <= highest)
					? (publication?.generation ?? null)
					: undefined;
		} else if (minimumBirthMap === null && publication !== undefined) {
			minimumBirthMap = publication.generation;
		}
		if (witness !== undefined) {
			netdevHistory.set(entry.iface, {
				netdev: witness,
				highestIfindex:
					ifindex === null || highest === null
						? null
						: Math.max(ifindex, highest ?? ifindex),
				minimumBirthMap,
			});
		}
		stamps.set(key, {
			since: keep ? prior.since : at,
			generation:
				publication === undefined
					? undefined
					: ((keep ? prior.generation : undefined) ?? publication.generation),
			netdev: witness,
			minimumBirthMap,
		});
	}
}

export function bondRowNetdevReplaced(entry: BondEntry): boolean {
	return netdevHistory.get(entry.iface)?.netdev.current() === false;
}

export function bondRowStamp(
	entry: Pick<BondEntry, "iface" | "ip" | "linkId">,
): BondRowStamp | undefined {
	const stamp = stamps.get(bondRowKey(entry));
	return stamp?.netdev?.current() === false ? undefined : stamp;
}

export function bondRowListApplied(
	stamp: BondRowStamp,
	applied: AppliedBindMap | null,
): boolean {
	return (
		!inDoubt &&
		applied !== null &&
		stamp.generation !== undefined &&
		applied.generation >= stamp.generation &&
		knownLists.get(applied.generation) === applied.ips_file_sha256
	);
}

export function bondRowHeldSince(
	entry: Pick<BondEntry, "iface" | "ip" | "linkId">,
): number | undefined {
	return bondRowStamp(entry)?.since;
}

export function resetBondRowAgesForTest(): void {
	stamps.clear();
	netdevHistory.clear();
	knownLists.clear();
	lastUncertaintyEpoch = undefined;
	inDoubt = false;
	clock = () => performance.now();
}

export function setBondRowClockForTest(fn: (() => number) | null): void {
	clock = fn ?? (() => performance.now());
}
