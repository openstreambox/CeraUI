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

/*
  Scan-based channel choice for the hotspot's 2.4 GHz Auto entries.

  Left alone, NetworkManager resolves an AP profile with no channel by hashing
  the SSID over 1/6/11/13: it never scans. With the default SSID every box
  therefore sits on the same channel for life, about a third of them on channel
  1, however crowded that channel is. CeraUI resolves Auto itself instead: it
  reads the networks the radios last heard, picks the least occupied of the
  three non-overlapping channels, and writes that channel for this activation
  only. The saved selection stays Auto, so the next start chooses again.
*/

import { logger } from "../../helpers/logger.ts";
import { nmScanResults } from "../network/network-manager.ts";
import { nmcliParseSep } from "../network/network-manager-output.ts";
import {
	AUTO_WIFI_CHANNELS,
	type AutoWifiChannel,
	type DerivedApChannel,
	explicitChannelId,
	isAutoWifiChannelName,
	type WifiChannel,
} from "./wifi-channels.ts";

/** One network a radio heard: its channel and nmcli signal quality (0-100). */
export type ChannelScanSample = { chan: number; signal: number };

/** The three 20 MHz channels that do not overlap each other. */
export const AUTO_HOTSPOT_CANDIDATES = [1, 6, 11] as const;

/** The channel used when there is nothing to judge by. */
export const AUTO_HOTSPOT_FALLBACK = 6;

/** Tie order: the fallback first, then the outer channels. */
const PREFERENCE = [6, 11, 1] as const;

/** A 20 MHz 2.4 GHz signal reaches four channel numbers to each side. */
const OVERLAP_SPAN = 5;

/** The 2.4 GHz Auto entries this module resolves; `auto_50` is left to NetworkManager. */
export function isScanResolvedAuto(
	channel: string | undefined,
): channel is Extract<AutoWifiChannel, "auto" | "auto_24"> {
	return channel === "auto" || channel === "auto_24";
}

/**
 * How much a network on `heard` disturbs an AP on `candidate`, in fifths: 5 on
 * the same channel, falling by one per channel number to 0 five numbers away.
 * Integer weights keep equal occupancy exactly equal, so ties follow the
 * preference order instead of floating-point rounding.
 */
export function channelOverlap(heard: number, candidate: number): number {
	const distance = Math.abs(heard - candidate);
	return distance >= OVERLAP_SPAN ? 0 : OVERLAP_SPAN - distance;
}

/**
 * Pick the least occupied of 1/6/11 among the channels this radio may use.
 *
 * Each heard network adds its signal quality, scaled by how far its channel
 * overlaps the candidate, so one strong neighbour outweighs several faint ones
 * and a network on channel 3 counts against both 1 and 6. Ties go to 6, then
 * 11, then 1. With no usable sample the answer is 6.
 *
 * Returns `undefined` only when none of 1/6/11 is usable here; the caller then
 * leaves the choice to NetworkManager as before.
 */
export function pickAutoHotspotChannel(
	scan: readonly ChannelScanSample[] | undefined,
	usable: readonly number[],
): number | undefined {
	const candidates = PREFERENCE.filter((c) => usable.includes(c));
	if (candidates.length === 0) return undefined;

	const heard = (scan ?? []).filter(
		(s) =>
			Number.isInteger(s.chan) &&
			s.chan >= 1 &&
			s.chan <= 14 &&
			Number.isFinite(s.signal),
	);
	if (heard.length === 0)
		return candidates.includes(AUTO_HOTSPOT_FALLBACK)
			? AUTO_HOTSPOT_FALLBACK
			: candidates[0];

	let best: number | undefined;
	let bestScore = Number.POSITIVE_INFINITY;
	for (const candidate of candidates) {
		let score = 0;
		for (const sample of heard) {
			const weight = Math.min(Math.max(Math.round(sample.signal), 1), 100);
			score += weight * channelOverlap(sample.chan, candidate);
		}
		// Strictly lower only, so equal scores keep the preference order.
		if (score < bestScore) {
			best = candidate;
			bestScore = score;
		}
	}
	return best;
}

/**
 * Parse `nmcli -t -f BSSID,CHAN,SIGNAL device wifi list` rows. A network heard
 * by several radios counts once, at its strongest; BSSIDs in `exclude` (the
 * box's own access point) and rows that do not parse are skipped.
 */
export function parseChannelScan(
	rows: readonly string[],
	exclude: ReadonlySet<string> = new Set(),
): ChannelScanSample[] {
	const strongest = new Map<string, ChannelScanSample>();
	for (const row of rows) {
		if (!row) continue;
		const [bssid, chan, signal] = nmcliParseSep(row);
		const key = (bssid ?? "").toLowerCase();
		if (!key || exclude.has(key)) continue;
		const chanValue = Number.parseInt(chan ?? "", 10);
		const signalValue = Number.parseInt(signal ?? "", 10);
		if (Number.isNaN(chanValue) || Number.isNaN(signalValue)) continue;
		const seen = strongest.get(key);
		if (!seen || seen.signal < signalValue)
			strongest.set(key, { chan: chanValue, signal: signalValue });
	}
	return [...strongest.values()];
}

/**
 * The networks NetworkManager last heard on any radio, without starting a new
 * scan (`--rescan no`), so a hotspot start never waits on one. `undefined`
 * when the list could not be read.
 */
export async function readChannelScan(
	exclude: ReadonlySet<string> = new Set(),
): Promise<ChannelScanSample[] | undefined> {
	const rows = await nmScanResults("BSSID,CHAN,SIGNAL");
	return rows ? parseChannelScan(rows, exclude) : undefined;
}

export type ResolvedAutoChannel = {
	/** The saved selection, restored on the profile once the AP is up. */
	auto: Extract<AutoWifiChannel, "auto" | "auto_24">;
	channel: number;
	nmBand: "bg";
	nmChannel: string;
};

/**
 * Resolve a 2.4 GHz Auto selection to a concrete channel for one activation.
 * `undefined` for any other selection, or when 1/6/11 are all unusable here.
 */
export async function resolveAutoHotspotChannel(
	selection: string | undefined,
	derived: readonly DerivedApChannel[],
	readScan: () => Promise<readonly ChannelScanSample[] | undefined>,
	/**
	 * The adapter's own offered channels. The derivation is shared by every
	 * radio, so a 5 GHz-only adapter must not inherit another radio's 2.4 GHz
	 * channels from it.
	 */
	offered?: readonly WifiChannel[],
): Promise<ResolvedAutoChannel | undefined> {
	if (!isScanResolvedAuto(selection)) return undefined;
	const usable = derived
		.filter(
			(c) =>
				c.band === "bg" &&
				(offered === undefined ||
					offered.includes(explicitChannelId(c.channel))),
		)
		.map((c) => c.channel);
	// Nothing to choose from (no 2.4 GHz rules read yet): no scan read either.
	if (pickAutoHotspotChannel([], usable) === undefined) return undefined;
	let scan: readonly ChannelScanSample[] | undefined;
	try {
		scan = await readScan();
	} catch {
		scan = undefined;
	}
	const channel = pickAutoHotspotChannel(scan, usable);
	if (channel === undefined) return undefined;
	logger.info(
		`hotspot Auto resolved to channel ${channel} from ${scan?.length ?? 0} heard networks`,
	);
	return {
		auto: selection,
		channel,
		nmBand: "bg",
		nmChannel: String(channel),
	};
}

/** The profile fields that put a resolved activation back on its Auto selection. */
export function autoChannelRestoreFields(
	auto: ResolvedAutoChannel["auto"],
): Record<string, string> {
	if (!isAutoWifiChannelName(auto)) return {};
	return {
		"802-11-wireless.band": AUTO_WIFI_CHANNELS[auto].nmBand,
		"802-11-wireless.channel": AUTO_WIFI_CHANNELS[auto].nmChannel,
	};
}

/**
 * The selection discovery should keep for profile `uuid` when it reads `band`
 * and `channel` from it: the stored scanned Auto selection while the profile
 * still carries exactly the channel an Auto start wrote and could not put back
 * (see `recordHotspotAutoChannel`), otherwise `undefined`, and the profile's
 * own channel is adopted as before. A pending marker (a crash between noting
 * a channel and learning its write outcome) leaves the profile's channel
 * unexplained either way, so Auto is kept and the next start scans again;
 * the profile's fixed channel is never adopted from that state.
 */
export function autoSelectionForProfile(
	stored:
		| {
				channel?: WifiChannel;
				autoChannel?: {
					conn: string;
					channel: string;
					pending?: true | undefined;
				};
		  }
		| undefined,
	uuid: string,
	band: string | undefined,
	channel: string | undefined,
): Extract<AutoWifiChannel, "auto" | "auto_24"> | undefined {
	if (
		stored?.autoChannel?.pending &&
		stored.autoChannel.conn === uuid &&
		isScanResolvedAuto(stored.channel)
	)
		return stored.channel;
	if (
		!stored?.autoChannel ||
		stored.autoChannel.conn !== uuid ||
		!isScanResolvedAuto(stored.channel) ||
		band !== "bg" ||
		channel !== stored.autoChannel.channel
	)
		return undefined;
	return stored.channel;
}
