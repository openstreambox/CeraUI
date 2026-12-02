/**
 * bond-bandwidth.ts — pure, rune-free aggregation of the bonded links' working
 * bandwidth for the Network destination.
 *
 * Extracted from BondedLinksSection so the rule is unit-testable and lives in
 * ONE place.
 */

import type { LinkSignal } from "$lib/types/hud";

/**
 * A link's upstream rate in kbps: the interface's measured per-second rate
 * from the kernel counters, everything the link sends.
 *
 * `null` when the backend reports no measured rate. The stream-gated
 * `throughputKbps` is not a stand-in: it reads 0 whenever no stream runs and
 * counts something else while one does, so the caller shows no number rather
 * than a guess or a forced zero.
 */
export function linkUpKbps(
	link: Pick<LinkSignal, "rateTxKbps">,
): number | null {
	return link.rateTxKbps ?? null;
}

export type BondBandwidth = {
	/** Sum of the measured upload rates; null when bonded links report none. */
	upKbps: number | null;
	downKbps: number;
	/** False when no link reports a downstream rate, so the UI can omit it. */
	hasDownstream: boolean;
};

/** Consolidated bandwidth across every link currently enabled in the bond. */
export function aggregateBondBandwidth(
	links: readonly LinkSignal[],
): BondBandwidth {
	let upKbps = 0;
	let anyEnabled = false;
	let anyUpRate = false;
	let downKbps = 0;
	let hasDownstream = false;

	for (const link of links) {
		if (link.rateRxKbps !== null && link.rateRxKbps !== undefined) {
			hasDownstream = true;
		}
		if (!link.enabled) continue;
		anyEnabled = true;
		const up = linkUpKbps(link);
		if (up !== null) {
			anyUpRate = true;
			upKbps += up;
		}
		downKbps += link.rateRxKbps ?? 0;
	}

	return {
		upKbps: anyEnabled && !anyUpRate ? null : upKbps,
		downKbps,
		hasDownstream,
	};
}
