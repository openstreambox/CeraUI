/*
  MODEMS THIS STREAM LOST.

  A modem that loses its address leaves the published list, the sender drops its
  socket, and its telemetry row is gone. Counted from the rows alone, a bond of
  three with one dead modem is a healthy bond of two. This record keeps the
  modems and cellular dongles that carried data in the current stream, so that
  one without a row still counts as down and keeps its name.

  Only those: a box moves away from its Wi-Fi network or its cable on purpose,
  and a stream that goes on over its modems is healthy. A tethered phone is not
  counted either.

  A modem is known by the sender's echo of its minted `link_id`, never by its
  interface or its position: it can return under another interface name or behind
  its CLAT translator, and the first reports after a list change still describe
  the old rows.

  Not missed: a modem the streamer switched off, and one that never carried. The
  record lives in memory, outlasts a restart of the sender within one stream and
  starts empty with the next.

  A sender that runs without a bind map echoes no id. Any of its rows can be a
  modem from this record, so nothing is missed until its reports name every row
  again.
*/

import type { SenderStats } from "@ceraui/srtla-send/control";
import type { Telemetry } from "@ceraui/srtla-send/telemetry";

import { getPhysicalDeviceByLinkId } from "../modems/physical-identity.ts";
import { isBondOptedOut } from "../network/bond-preference.ts";
import {
	getModemNetMarker,
	getRouterCellularMarker,
} from "../network/router-cellular-scan.ts";
import { peekBondKeys } from "./bond-entry.ts";
import { LINK_CARRYING_SHOW_MS, linkMadeProgress } from "./link-progress.ts";
import { identityForLinkId } from "./link-registry.ts";
import type { LostLinkEntry } from "./link-telemetry-rows.ts";

interface StreamLink {
	/** The modem's interface, also while its CLAT translator has the row. */
	iface: string;
	/** The modem's own key when its id comes from the USB port. */
	unit: string | undefined;
	bytes: number | undefined;
	carried: boolean;
	/** The sender's latest report has a row for it. */
	listed: boolean;
	/** The last report that had the link up. */
	upMs: number;
	/** The sender had given the link up while it still had a row. */
	down: boolean;
	/** The device is not plugged in. */
	gone: boolean;
}

const links = new Map<string, StreamLink>();

/** When the current run of reports that name every row began. */
let namedSinceMs = Number.NEGATIVE_INFINITY;

export function forgetStreamLinks(): void {
	links.clear();
	namedSinceMs = Number.NEGATIVE_INFINITY;
}

const isCellular = (iface: string): boolean =>
	getModemNetMarker(iface) !== undefined ||
	getRouterCellularMarker(iface) !== undefined;

/** Take in one fresh sender report. `states` are its links in the same order. */
export function observeStreamLinks(
	rows: Telemetry["connections"],
	states: SenderStats["links"] | undefined,
	nowMs: number,
): void {
	if (rows.some((row) => row.link_id === undefined)) {
		namedSinceMs = Number.POSITIVE_INFINITY;
		return;
	}
	namedSinceMs = Math.min(namedSinceMs, nowMs);
	const listed = new Set<string>();
	const added = new Set<string>();
	for (const [position, row] of rows.entries()) {
		const id = row.link_id;
		if (id === undefined) continue;
		const known = links.get(id);
		// A row on its way out is no longer published.
		const iface = identityForLinkId(id)?.iface ?? known?.iface;
		if (iface === undefined) continue;
		listed.add(id);
		if (known === undefined) {
			added.add(iface);
			// Asked while it has a row: the marker goes with the device.
			if (!isCellular(iface)) continue;
		}
		const state = states?.[position];
		const down = state !== undefined && (!state.connected || state.timed_out);
		const bytes = row.bytes_sent_total;
		links.set(id, {
			iface,
			unit: peekBondKeys(iface)?.deviceLinkId ?? known?.unit,
			bytes,
			carried:
				known?.carried === true ||
				linkMadeProgress(
					{
						iface,
						bitrate_bps: row.bitrate_bps,
						...(bytes === undefined ? {} : { bytes_sent_total: bytes }),
					},
					known?.bytes,
				),
			listed: true,
			upMs: down ? (known?.upMs ?? nowMs) : nowMs,
			down,
			gone: false,
		});
	}
	for (const [id, link] of links) {
		if (listed.has(id)) continue;
		// A device whose id changed in place has its row under the new one.
		const renamed = link.listed && added.has(link.iface);
		const iface = currentInterface(id, link.iface);
		link.listed = false;
		link.gone = iface === undefined;
		link.iface = iface ?? link.iface;
		if (
			!link.carried ||
			renamed ||
			isOnAnotherPort(link, listed) ||
			(iface !== undefined && isBondOptedOut(iface))
		)
			links.delete(id);
	}
}

/** The interface the device has now; `undefined` while it is not plugged in. */
function currentInterface(id: string, last: string): string | undefined {
	const iface = getPhysicalDeviceByLinkId(id)?.ifname ?? last;
	return peekBondKeys(iface)?.linkId === id ? iface : undefined;
}

/** A modem known by its USB port has another id on another port. */
function isOnAnotherPort(
	{ unit }: StreamLink,
	listed: ReadonlySet<string>,
): boolean {
	return (
		unit !== undefined &&
		[...listed].some((other) => links.get(other)?.unit === unit)
	);
}

/**
 * The modems without a row that the stream is missing. One that was up until
 * then is given the dwell of a listed link that stops carrying, so a short
 * reload or redial says nothing. After reports without ids it starts again.
 */
export function lostLinks(nowMs: number): LostLinkEntry[] {
	if (nowMs - namedSinceMs < LINK_CARRYING_SHOW_MS) return [];
	const lost: LostLinkEntry[] = [];
	for (const [id, link] of links) {
		if (link.listed) continue;
		if (!link.down && nowMs - link.upMs < LINK_CARRYING_SHOW_MS) continue;
		// Without the serial or IMEI part that tells two alike units apart.
		const name = getPhysicalDeviceByLinkId(id)?.displayName.split(/ [-·] /)[0];
		lost.push({
			link_id: id,
			iface: link.iface,
			...(link.gone ? { gone: true } : {}),
			...(name ? { name } : {}),
		});
	}
	return lost;
}
