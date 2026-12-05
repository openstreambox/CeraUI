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
 * Builds the evaluator's inputs from what the box already measures. Pure: the
 * runtime gathers one snapshot per tick and this turns it into
 * {@link TrialInputs}.
 *
 * An input is set only from a live, fresh source. Everything else stays
 * undefined, and the evaluator reports it as `unavailable:*` and does not try.
 * Inputs with no source on this branch, and why:
 *
 * - `privacy`, `brb`, `countdown`, `hold`, `viewerAffected`: no such stream
 *   states or streamer control exist here.
 * - `handover`, `handoverAge`, `changesPerMinute`, `bucket`,
 *   `bucketStableSeconds`, `memory`: no cell-change history or radio bucket
 *   is kept yet.
 * - `recovery`, `dataAvailable`, `littleToGain`, `movingKmh`: no per-modem
 *   recovery flag, data allowance, gain estimate or position.
 * - `publicAge`, `endIn`, `steadySeconds`, `streamAge`, `streamTrialAges`: no
 *   stream timeline or encoder steadiness signal reaches the modem module.
 * - per other link `cleanPeak`, `peakAge`, `rttP95`, `nakRising`: the sender
 *   reports instant values only; no rolling window is kept.
 */

import type { ModeTrialRecord, RadioHealth } from "@ceraui/rpc/schemas";
import type { LinkTelemetryEntry } from "../streaming/link-telemetry-rows.ts";
import {
	type OtherLink,
	passiveTrialHint,
	type TrialInputs,
} from "./mode-choice.ts";

/** Same freshness window as the radio health record itself. */
export const MODE_INPUT_FRESH_MS = 65_000;
/** Assumed link-out of a switch whose record has no estimate. */
const DEFAULT_LINK_OUT_SECONDS = 55;

export interface ModeTrialSnapshot {
	now: number;
	currentMode: TrialInputs["currentMode"];
	locked: boolean;
	model: string | undefined;
	ifname: string;
	/** Whether a stream is running. */
	streaming: boolean;
	/** Another mode or settings write holds the shared slot. */
	modeWriteBusy: boolean;
	/** This modem's radio health record, if any. */
	radio: RadioHealth | undefined;
	/** The sender's per-link rows, or undefined when there is no fresh telemetry. */
	links: readonly LinkTelemetryEntry[] | undefined;
	/** SRT latency in ms, the budget the other links' RTT is judged against. */
	latencyBudgetMs: number | undefined;
	/** This modem's stored history. */
	history: readonly ModeTrialRecord[];
	/** Every modem's stored history, this one included. */
	boxHistory: readonly ModeTrialRecord[];
}

function fresh(at: number, now: number): boolean {
	return Number.isFinite(at) && now >= at && now - at <= MODE_INPUT_FRESH_MS;
}

/**
 * The serving layer, only from the modem's own serving-cell report. A layer
 * from another source (or a stale one) cannot tell NSA from LTE and is unknown.
 */
export function servingLayerOf(
	radio: RadioHealth | undefined,
	now: number,
): TrialInputs["servingLayer"] {
	const layer = radio?.layer;
	if (!layer || !fresh(layer.capturedAt, now)) return undefined;
	if (layer.source !== "QENG servingcell") return undefined;
	switch (layer.value) {
		case "LTE":
			return "lte";
		case "LTE + NR (NSA)":
		case "NR (NSA; anchor unavailable)":
			return "nsa";
		case "NR (SA)":
			return "sa";
		default:
			return undefined;
	}
}

function freshNumber(
	metric: RadioHealth["metrics"][string] | undefined,
	unit: string,
	now: number,
): number | undefined {
	if (!metric || metric.unit !== unit || !fresh(metric.capturedAt, now))
		return undefined;
	return typeof metric.value === "number" && Number.isFinite(metric.value)
		? metric.value
		: undefined;
}

/** A passive hint from NR SINR and LTE transmit power, when they are fresh. */
export function radioHintOf(
	radio: RadioHealth | undefined,
	now: number,
): string | undefined {
	if (!radio) return undefined;
	const nrSinr = freshNumber(radio.metrics["nr.sinr"], "dB", now);
	const txDbm = freshNumber(radio.metrics.lteTxPower, "dBm", now);
	return passiveTrialHint({
		...(nrSinr === undefined ? {} : { nrSinr }),
		...(txDbm === undefined ? {} : { txDbm }),
	});
}

/** A confirmed switch took the link out, whoever asked for it. */
function isSwitch(r: ModeTrialRecord): boolean {
	return r.outcome === "applied";
}

/** Ages in seconds of this modem's switches, newest history first or not. */
export function trialAgesOf(
	history: readonly ModeTrialRecord[],
	now: number,
): number[] {
	return history
		.filter((r) => isSwitch(r) && r.at <= now)
		.map((r) => (now - r.at) / 1000);
}

/** Link-out seconds every modem's switches spent in the last hour. */
export function boxOutSecondsOf(
	boxHistory: readonly ModeTrialRecord[],
	now: number,
): number {
	let total = 0;
	for (const r of boxHistory)
		if (isSwitch(r) && r.at <= now && now - r.at < 3_600_000)
			total += r.estimatedLinkOutSeconds ?? DEFAULT_LINK_OUT_SECONDS;
	return total;
}

/** The kernel interface a sender row's traffic belongs to. */
function deviceOf(row: LinkTelemetryEntry): string {
	return row.device_iface ?? row.iface;
}

/**
 * This modem's share and the other links, from fresh sender rows. A link the
 * sender lists is `ready`; it is `acked` only while data is going out on it.
 * Rows of one device (a CLAT translator and its modem) count as one link.
 */
export function bondInputsOf(
	links: readonly LinkTelemetryEntry[] | undefined,
	ifname: string,
): { candidateShare?: number; others?: OtherLink[] } {
	if (!links) return {};
	const byDevice = new Map<string, LinkTelemetryEntry[]>();
	for (const row of links) {
		if (row.stale) return {};
		const key = deviceOf(row);
		byDevice.set(key, [...(byDevice.get(key) ?? []), row]);
	}
	const sum = (rows: LinkTelemetryEntry[]) =>
		rows.every((r) => r.bitrate_bps !== undefined)
			? rows.reduce((n, r) => n + (r.bitrate_bps ?? 0), 0)
			: undefined;
	const own = byDevice.get(ifname);
	const others: OtherLink[] = [];
	for (const [device, rows] of byDevice) {
		if (device === ifname) continue;
		const load = sum(rows);
		others.push({
			ready: true,
			acked: rows.some((r) => r.carrying === true),
			...(load === undefined ? {} : { load }),
		});
	}
	const share = own ? sum(own) : undefined;
	return {
		...(share === undefined ? {} : { candidateShare: share }),
		others,
	};
}

export function modeTrialInputs(s: ModeTrialSnapshot): TrialInputs {
	const window = s.streaming ? "covered" : "idle";
	const hint = radioHintOf(s.radio, s.now);
	const servingLayer = servingLayerOf(s.radio, s.now);
	const inputs: TrialInputs = {
		now: s.now,
		window,
		currentMode: s.currentMode,
		locked: s.locked,
		capable: s.model?.startsWith("RM520") === true,
		otherAction: s.modeWriteBusy,
		trialAges: trialAgesOf(s.history, s.now),
		boxOutSeconds: boxOutSecondsOf(s.boxHistory, s.now),
		...(hint === undefined ? {} : { hint }),
		...(servingLayer === undefined ? {} : { servingLayer }),
	};
	if (window === "covered") {
		Object.assign(inputs, bondInputsOf(s.links, s.ifname));
		if (
			s.latencyBudgetMs !== undefined &&
			Number.isFinite(s.latencyBudgetMs) &&
			s.latencyBudgetMs > 0
		)
			inputs.latencyBudget = s.latencyBudgetMs;
	}
	return inputs;
}
