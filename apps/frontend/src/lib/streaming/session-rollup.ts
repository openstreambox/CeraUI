/**
 * Per-session ingest rollup — device-local only.
 *
 * Folds the live `status.linkTelemetry` feed (already broadcast by the backend,
 * no new collector) plus the measured bitrate into a single
 * end-of-stream summary: peak/avg bitrate, per-link uptime %, and a bond
 * drop-event count. The IngestStats panel samples one {@link SessionSample} per
 * telemetry tick while streaming, then calls {@link computeSessionRollup} on the
 * streaming→idle edge.
 *
 * Everything here is pure and rune-free so it is fully unit-testable and carries
 * NO network surface — there is no cloud/platform call anywhere in this module or
 * its consumer. The export helpers ({@link rollupToJson}, {@link rollupToCsv})
 * serialise the rollup for a client-side `URL.createObjectURL` download; they
 * never transmit it.
 */
import type { LinkTelemetryEntry } from "@ceraui/rpc/schemas";

/** One sampled link inside a {@link SessionSample}. */
export interface SessionSampleLink {
	iface: string;
	link_id?: string | undefined;
	/** A stale link counts as down for uptime/drop purposes. */
	stale: boolean;
	/** Round-trip time at sample time, ms. */
	rtt: number;
	/** Cumulative NAK counter at sample time (monotonic per link). */
	nak: number;
	/**
	 * The sender's `weight_percent` at sample time: its score for where it can
	 * send next (high on an idle link), not a traffic share.
	 */
	weight: number;
	/** The link's cumulative wire bytes at sample time; absent when unknown. */
	bytes?: number;
	/** The link's measured wire rate at sample time, bits/s; absent when unknown. */
	bitrate?: number;
}

/** One sampled instant of a streaming session. */
export interface SessionSample {
	/** Measured wire rate in kbps, or null when there was no fresh reading. */
	bitrateKbps: number | null;
	/** Wall-clock instant the sample was taken, ms epoch (drives duration). */
	capturedAt: number;
	/**
	 * The sender's cumulative wire-byte counter at sample time (bytes).
	 *
	 * Carried through VERBATIM, never integrated from `bitrateKbps` — a rate
	 * integrated on this side loses every byte sent during a missed tick, a
	 * reload, or a reconnect, which is exactly what makes a client-side estimate
	 * unusable as a "total transferred". `undefined` means the sender did not
	 * report one (pre-ADR-002): UNKNOWN, never zero.
	 */
	bytesSentTotal?: number;
	/** Per-link telemetry at sample time. */
	links: ReadonlyArray<SessionSampleLink>;
}

/** Per-link rollup entry: the share of the session the link was carrying. */
export interface SessionLinkRollup {
	iface: string;
	link_id?: string | undefined;
	/** Percent of samples the link was present and fresh (0–100, integer). */
	uptimePercent: number;
	/**
	 * The link's measured share of the bytes the bond sent this session
	 * (0–100, integer), from the per-link byte counters, else from the summed
	 * per-second rates. `null` when the session reported neither: the
	 * sender's score is never a stand-in for it.
	 */
	contribution: number | null;
	/** Total NAKs observed (peak of the monotonic cumulative counter). */
	nakTotal: number;
	/** Mean RTT while the link was present, ms (rounded). */
	avgRtt: number;
}

/** The end-of-session summary surfaced after the stream stops. */
export interface SessionRollup {
	/** Number of telemetry samples folded into this rollup. */
	sampleCount: number;
	/** Highest measured rate, kbps; null if none was measured. */
	peakBitrateKbps: number | null;
	/** Mean of measured rates, kbps (rounded); null if none was measured. */
	avgBitrateKbps: number | null;
	/**
	 * Bond drop events: each time any link transitioned from up (present + fresh)
	 * to down (absent or stale) between consecutive samples. Summed across links.
	 */
	dropCount: number;
	/** Session wall-clock span (last − first sample instant), ms (≥ 0). */
	durationMs: number;
	/**
	 * Total wire bytes the bond sent this session — the sender's own cumulative
	 * counter, taken as the MAXIMUM across samples. The counter is monotonic, so
	 * the max IS the final value while also being immune to a last sample that
	 * arrived stale or without the field. `undefined` when no sample reported it.
	 */
	bytesSentTotal?: number;
	/** Per-link uptime + diagnostics, in first-seen interface order. */
	links: SessionLinkRollup[];
}

/** Coerce any numeric to a finite, non-negative integer count (else 0). */
function asCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: 0;
}

/** A cumulative byte counter, or `undefined` when it is genuinely unknown. */
function asCumulativeBytes(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

/** A measured rate, or `undefined` when it is genuinely unknown. */
function asRate(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

function withKnown<K extends string>(
	key: K,
	value: number | undefined,
): { [P in K]?: number } {
	return (value === undefined ? {} : { [key]: value }) as { [P in K]?: number };
}

/**
 * Each link's measured share of what the bond sent this session, percent.
 *
 * Bytes first: per link, the growth of its cumulative counter between
 * consecutive samples it appears in (a counter that went backwards restarted,
 * so its new value is what it sent since). That needs every link to report a
 * counter in every sample it appears in, else the shares would compare unlike
 * things. Otherwise each link's part of the summed per-second rates, over
 * samples whose every fresh link reports a rate (time-weighted, like bytes).
 * Neither: no share (`null`).
 */
function sessionShares(
	samples: ReadonlyArray<SessionSample>,
	keys: readonly string[],
): Map<string, number | null> {
	const shares = new Map<string, number | null>(keys.map((k) => [k, null]));

	const counted = samples.every((s) =>
		s.links.every((l) => l.bytes !== undefined),
	);
	if (counted) {
		const sent = new Map<string, number>();
		const last = new Map<string, number>();
		for (const s of samples) {
			for (const l of s.links) {
				const key = sessionLinkKey(l);
				const bytes = l.bytes as number;
				const prev = last.get(key);
				if (prev !== undefined) {
					sent.set(
						key,
						(sent.get(key) ?? 0) + (bytes >= prev ? bytes - prev : bytes),
					);
				}
				last.set(key, bytes);
			}
		}
		const total = [...sent.values()].reduce((a, b) => a + b, 0);
		if (total > 0) {
			for (const key of keys) {
				shares.set(key, Math.round(((sent.get(key) ?? 0) / total) * 100));
			}
			return shares;
		}
	}

	const sums = new Map<string, number>();
	let total = 0;
	for (const s of samples) {
		const fresh = s.links.filter((l) => !l.stale);
		if (fresh.length === 0 || fresh.some((l) => l.bitrate === undefined))
			continue;
		for (const l of fresh) {
			const key = sessionLinkKey(l);
			const bps = l.bitrate as number;
			sums.set(key, (sums.get(key) ?? 0) + bps);
			total += bps;
		}
	}
	if (total <= 0) return shares;
	for (const key of keys) {
		shares.set(key, Math.round(((sums.get(key) ?? 0) / total) * 100));
	}
	return shares;
}

/**
 * Build a {@link SessionSample} from measured bitrate and a telemetry frame's
 * link diagnostics. Missing rates and byte counts never collapse to zero.
 */
export function createSample(
	bitrateKbps: number | undefined,
	links:
		| ReadonlyArray<
				Pick<
					LinkTelemetryEntry,
					| "iface"
					| "link_id"
					| "stale"
					| "rtt_ms"
					| "nak_count"
					| "weight_percent"
					| "bytes_sent_total"
					| "bitrate_bps"
				>
		  >
		| undefined,
	capturedAt: number = Date.now(),
	bytesSentTotal?: number,
): SessionSample {
	const cumulative = asCumulativeBytes(bytesSentTotal);
	return {
		bitrateKbps:
			bitrateKbps !== undefined &&
			Number.isFinite(bitrateKbps) &&
			bitrateKbps >= 0
				? Math.trunc(bitrateKbps)
				: null,
		capturedAt,
		...(cumulative === undefined ? {} : { bytesSentTotal: cumulative }),
		links: (links ?? []).map((l) => ({
			iface: l.iface,
			...(l.link_id ? { link_id: l.link_id } : {}),
			stale: l.stale === true,
			rtt: asCount(l.rtt_ms),
			nak: asCount(l.nak_count),
			weight: asCount(l.weight_percent),
			...withKnown("bytes", asCumulativeBytes(l.bytes_sent_total)),
			...withKnown("bitrate", asRate(l.bitrate_bps)),
		})),
	};
}

/** Legacy observations must never alias an identified link, even on the same ifname. */
export function sessionLinkKey(
	link: Pick<LinkTelemetryEntry, "iface" | "link_id">,
): string {
	return link.link_id ? `id:${link.link_id}` : `iface:${link.iface}`;
}

/**
 * Reduce a session's samples into a {@link SessionRollup}. An empty session
 * yields no rate and no links (never throws). Bitrate peak/avg are over
 * measured samples; uptime and drops are derived from per-link
 * presence + staleness across the sample sequence.
 */
export function computeSessionRollup(
	samples: ReadonlyArray<SessionSample>,
): SessionRollup {
	const sampleCount = samples.length;
	if (sampleCount === 0) {
		return {
			sampleCount: 0,
			peakBitrateKbps: null,
			avgBitrateKbps: null,
			dropCount: 0,
			durationMs: 0,
			links: [],
		};
	}

	let peak = 0;
	let sum = 0;
	let measuredCount = 0;
	let bytesSentTotal: number | undefined;
	for (const s of samples) {
		const br = s.bitrateKbps;
		if (br !== null && Number.isFinite(br) && br >= 0) {
			peak = Math.max(peak, br);
			sum += br;
			measuredCount++;
		}
		const cumulative = asCumulativeBytes(s.bytesSentTotal);
		if (cumulative !== undefined && (bytesSentTotal ?? -1) < cumulative) {
			bytesSentTotal = cumulative;
		}
	}

	const first = samples[0];
	const last = samples[sampleCount - 1];
	const durationMs =
		first !== undefined && last !== undefined
			? Math.max(0, last.capturedAt - first.capturedAt)
			: 0;

	// First-seen identity order, with the most recent observed ifname for support.
	const observed = new Map<string, SessionSampleLink>();
	for (const s of samples) {
		for (const l of s.links) {
			observed.set(sessionLinkKey(l), l);
		}
	}

	const shares = sessionShares(samples, [...observed.keys()]);

	let dropCount = 0;
	const links: SessionLinkRollup[] = Array.from(observed, ([key, latest]) => {
		let upSamples = 0;
		let wasUp = false;
		let presentSamples = 0;
		let rttSum = 0;
		let nakTotal = 0;
		for (let i = 0; i < samples.length; i++) {
			const sample = samples[i];
			if (sample === undefined) continue;
			const link = sample.links.find((l) => sessionLinkKey(l) === key);
			const up = link !== undefined && !link.stale;
			if (up) upSamples++;
			// Count a drop only on a real up→down edge (not the initial sample).
			if (i > 0 && wasUp && !up) dropCount++;
			wasUp = up;

			if (link !== undefined) {
				presentSamples++;
				rttSum += asCount(link.rtt);
				if (link.nak > nakTotal) nakTotal = asCount(link.nak);
			}
		}
		return {
			iface: latest.iface,
			...(latest.link_id ? { link_id: latest.link_id } : {}),
			uptimePercent: Math.round((upSamples / sampleCount) * 100),
			contribution: shares.get(key) ?? null,
			nakTotal,
			avgRtt: presentSamples > 0 ? Math.round(rttSum / presentSamples) : 0,
		};
	});

	return {
		sampleCount,
		peakBitrateKbps: measuredCount === 0 ? null : peak,
		avgBitrateKbps:
			measuredCount === 0 ? null : Math.round(sum / measuredCount),
		dropCount,
		durationMs,
		...(bytesSentTotal === undefined ? {} : { bytesSentTotal }),
		links,
	};
}

/** Serialise a rollup to a stable, pretty-printed JSON string (device-local). */
export function rollupToJson(rollup: SessionRollup): string {
	return JSON.stringify(
		{ ...rollup, links: rollup.links.map(({ link_id: _id, ...link }) => link) },
		null,
		2,
	);
}

/** Escape a CSV field per RFC 4180 (quote + double inner quotes when needed). */
function csvField(value: string | number): string {
	const s = String(value);
	return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Serialise a rollup to CSV: a `metric,value` block for the session totals, a
 * blank separator, then an `iface,uptime_percent` block per link. Plain text,
 * no transmission — fed straight into a client-side Blob download.
 */
export function rollupToCsv(rollup: SessionRollup): string {
	const lines: string[] = [
		"metric,value",
		`peak_bitrate_kbps,${csvField(rollup.peakBitrateKbps ?? "")}`,
		`avg_bitrate_kbps,${csvField(rollup.avgBitrateKbps ?? "")}`,
		`drop_count,${csvField(rollup.dropCount)}`,
		`sample_count,${csvField(rollup.sampleCount)}`,
		`duration_ms,${csvField(rollup.durationMs)}`,
		`bytes_sent_total,${csvField(rollup.bytesSentTotal ?? "")}`,
		"",
		"iface,uptime_percent,contribution_percent,nak_total,avg_rtt_ms",
		...rollup.links.map(
			(l) =>
				`${csvField(l.iface)},${csvField(l.uptimePercent)},${csvField(l.contribution ?? "")},${csvField(l.nakTotal)},${csvField(l.avgRtt)}`,
		),
	];
	return lines.join("\n");
}
