/**
 * What each bonded link is doing right now, from srtla_send's own telemetry.
 *
 * Three readings, all pure and rune-free:
 *
 *  - **Share**: a link's part of the bytes the bond is sending this second,
 *    from each row's measured `bitrate_bps`. This is the traffic split.
 *  - **Headroom** is NOT computed here: it is the sender's `weight_percent`,
 *    passed through. srtla_send derives it from `window / (in_flight + 1)`
 *    times its quality multiplier, normalised across active links, so an idle
 *    link with a full window scores HIGH. It is the sender's score for where it
 *    can send next, never the traffic split, and summing it means nothing.
 *  - **Standby**: the sender counts the link as connected (`weight_percent > 0`
 *    only when the link is registered and has heard the receiver within the
 *    connection timeout; a connected link whose score or rounded share is 0
 *    also reads 0) and the row is fresh, yet the link sends under
 *    {@link STANDBY_SHARE} of the bond's bytes while other links carry the
 *    stream. Such a link still moves keepalives and ACKs, and the odd probe
 *    copy, so it is ready, not dead. A link at weight 0 is never called
 *    standby: that includes the failure case the "No stream data" line speaks
 *    for.
 *
 * Device sets key on `device_iface` when a row has one, so a CLAT
 * translator's row (`clat0`) counts for its modem, as the HUD lists it.
 */
import type {
	LinkTelemetryEntry,
	LinkTelemetryMessage,
} from "@ceraui/rpc/schemas";

/**
 * Below this part of the bond's bytes a registered link reads as standby. A
 * held-out link gets probe copies (one per hundred packets) and the measured
 * rate counts them, so "exactly zero" would flicker between standby and a
 * 1 % share; a link carrying real traffic is far above it.
 */
export const STANDBY_SHARE = 0.02;

type Row = Pick<
	LinkTelemetryEntry,
	"iface" | "device_iface" | "stale" | "weight_percent" | "bitrate_bps"
>;
type Feed = Pick<LinkTelemetryMessage, "stale"> & {
	links: readonly Row[];
};

/** The device a row's traffic belongs to: a CLAT translator's row names its modem. */
function deviceOf(row: Row): string {
	return row.device_iface ?? row.iface;
}

function isFresh(row: Row, feed: Feed | null | undefined): boolean {
	return feed?.stale !== true && row.stale !== true;
}

function rate(row: Row): number | undefined {
	const bps = row.bitrate_bps;
	return typeof bps === "number" && Number.isFinite(bps) && bps >= 0
		? bps
		: undefined;
}

/**
 * The bond's measured bytes per second across fresh rows, or `null` when any
 * fresh row does not report a rate (a share of an unknown total is unknown).
 */
function freshTotal(feed: Feed | null | undefined): number | null {
	if (!feed) return null;
	let total = 0;
	let any = false;
	for (const row of feed.links) {
		if (!isFresh(row, feed)) continue;
		const bps = rate(row);
		if (bps === undefined) return null;
		total += bps;
		any = true;
	}
	return any ? total : null;
}

/**
 * Share of the bond's measured bytes per row, as a fraction 0..1, or `null`
 * when unknown: a stale row or feed, a missing rate, or a bond sending nothing.
 */
export function linkShare(
	row: Row,
	feed: Feed | null | undefined,
): number | null {
	if (!isFresh(row, feed)) return null;
	const total = freshTotal(feed);
	const bps = rate(row);
	if (total === null || total <= 0 || bps === undefined) return null;
	return bps / total;
}

/** Share as a whole percent for display, `null` when unknown. */
export function linkSharePercent(
	row: Row,
	feed: Feed | null | undefined,
): number | null {
	const share = linkShare(row, feed);
	return share === null ? null : Math.round(share * 100);
}

/** Whether a row is a registered link the sender keeps in reserve right now. */
export function isStandbyRow(row: Row, feed: Feed | null | undefined): boolean {
	if (row.weight_percent <= 0) return false;
	const share = linkShare(row, feed);
	return share !== null && share < STANDBY_SHARE;
}

/**
 * Interfaces whose fresh rows the sender counts as connected. While one is, a
 * row on the interface is current data about that link, whatever its kernel
 * counters look like.
 */
export function liveMemberIfaces(feed: Feed | null | undefined): Set<string> {
	const ifaces = new Set<string>();
	for (const row of feed?.links ?? []) {
		if (isFresh(row, feed) && row.weight_percent > 0) ifaces.add(deviceOf(row));
	}
	return ifaces;
}

/**
 * Interfaces that are on standby as a device: at least one fresh row of the
 * interface is a standby row and none carries or is unknown. One row of a
 * device that carries (a CLAT translator beside its modem, say) keeps the
 * device off the list; an idle row the sender does not count as connected
 * neither adds nor blocks.
 */
export function standbyIfaces(feed: Feed | null | undefined): Set<string> {
	const standby = new Set<string>();
	const carrying = new Set<string>();
	for (const row of feed?.links ?? []) {
		if (!isFresh(row, feed)) continue;
		if (isStandbyRow(row, feed)) {
			standby.add(deviceOf(row));
			continue;
		}
		const share = linkShare(row, feed);
		if (share === null || share >= STANDBY_SHARE) carrying.add(deviceOf(row));
	}
	for (const iface of carrying) standby.delete(iface);
	return standby;
}
