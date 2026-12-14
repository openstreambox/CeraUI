/**
 * The fast loss detector: a radio that stops receiving while the stream runs
 * through it, before the kernel drops its association.
 *
 * Read-only and in-process; it asks for nothing itself. Every 20 ms, for each
 * watched radio, it reads the kernel counters (`/sys/class/net/<if>/carrier`
 * and `statistics/{rx,tx}_packets` and `tx_bytes`) and the sent bytes of the
 * other interfaces in the bond (the IP list on disk, `setup.ips_file`). The
 * rules and thresholds are those of the bench detector (gate revision 6):
 * - armed: the stream is on, it flows (all bond interfaces together send at
 *   least 1000 kbit/s scaled by this radio's share, this radio at least
 *   4 kbit/s over 5 s, and at least 10 packets/s come back), steadily for
 *   5 s, more than 10 s after an association change or its own fire;
 * - a stall: no packet received for 400 ms of sampled time (two samples more
 *   than 100 ms apart restart the clock) while at least one was sent;
 * - confirmed by the station table: the access point's inactive time is at
 *   least 300 ms, and either 5 frames went out during the stall (`mintx`) or
 *   one went out after the access point's last activity and is at least
 *   400 ms old without an ack (`unacked`);
 * - a stall that begins while armed keeps the radio armed for 3 s after the
 *   last packet received, even when the flow or steadiness rules drop with
 *   it; in that window only `unacked` counts.
 *
 * A confirmed stall becomes a `StallFire` for the steering code, which picks
 * the target and asks the actuator for the move. A fire holds the radio for
 * 10 s, like an association change; its `hold` dependency (scans, other Wi-Fi
 * work) is asked at the confirmation, right before a fire.
 */

import { readFile } from "node:fs/promises";
import { argMatch, ID_RE, run } from "../../../helpers/run.ts";
import { setup } from "../../setup.ts";
import { getNetworkInterfaces } from "../network-interfaces.ts";
import { ipListAddresses } from "./loss-watch.ts";

export const STALL_TICK_MS = 20;
export const STALL_MS = 400;
export const ARM_MS = 5_000;
export const HOLD_MS = 10_000;
/** All bond interfaces together, scaled by this radio's share. */
export const FLOW_KBIT = 1_000;
export const LINK_KBIT = 4;
export const LINK_MS = 5_000;
export const FLOW_RX_PPS = 10;
export const MIN_TX = 5;
export const POLL_GAP_MS = 100;
export const CONFIRM_MS = 300;
export const KEEP_MS = 3_000;
export const TXWAIT_MS = 400;
export const MARGIN_MS = 10;
/**
 * A fire stands this long while nothing comes in on its radio: the move may
 * wait on a scan for its target, and the sender may drain the stalled link to
 * a trickle meanwhile (no-flow), which must not cancel the move. It is the
 * hold after a fire, so a fire stands until the watch could fire again.
 */
export const FIRE_VALID_MS = HOLD_MS;
/** Sent intervals kept for the unacked rule. */
const MAX_INTERVALS = 64;
/** Fires that may wait for the runtime; older ones are dropped. */
export const STALL_MAX_PENDING = 64;
const STATION_TIMEOUT_MS = 1_000;
const PEERS_READ_MS = 1_000;

export type StallPath = "mintx" | "unacked";

export type StallFire = Readonly<{
	/** The physical radio. */
	radio: string;
	ifname: string;
	/** The access point it stalled on. */
	origin: string;
	path: StallPath;
	stalledMs: number;
	inactiveMs: number;
	txDuring: number;
	/** Monotonic ms. */
	at: number;
	/** The stream session it fired in; the move stands on that one only. */
	generation: number;
}>;

/** Why a stall was not fired on, for the journal. */
export type StallHeld = Readonly<{
	radio: string;
	ifname: string;
	why: string;
	stalledMs: number;
	at: number;
}>;

export type StallCounters = Readonly<{
	carrier: boolean;
	rx: number;
	tx: number;
	txBytes: number;
}>;

export type StallStation = Readonly<{
	bssid: string;
	inactiveMs: number;
	/** Seconds since the association. */
	connectedS: number | null;
}>;

export type StallStream = Readonly<{ on: boolean; generation: number }>;

export type StallWatchDeps = Readonly<{
	/** Monotonic ms. */
	now(): number;
	/** Undefined: unreadable, as with the carrier down. */
	counters(ifname: string): Promise<StallCounters | undefined>;
	/** The bytes the other interfaces of the bond sent. */
	peerBytes(ifname: string): Promise<number>;
	station(ifname: string): Promise<StallStation | null>;
	stream(): StallStream;
	/** Why the radio may not be fired on now (scans, other Wi-Fi work). */
	hold(radio: string, ifname: string): Promise<string | null>;
}>;

export type StallRadio = Readonly<{
	id: string;
	ifname: string;
	/** The access point the round saw it on, `null` when not associated. */
	bssid: string | null;
}>;

type Sample = { at: number; rx: number; tx: number; txb: number; pb: number };
type Interval = { start: number; end: number };
type Pending = { reads: number; maxInactive: number; firstAt: number };

type State = {
	ifname: string;
	bssid: string | null;
	carrierWas: boolean | null;
	assocAt: number;
	lastFire: number;
	lastRx: number | null;
	rxAt: number;
	txAtRx: number;
	lastTx: number | null;
	prevSample: number | null;
	intervals: Interval[];
	window: Sample[];
	longWindow: { at: number; txb: number }[];
	flowing: boolean;
	steadySince: number | null;
	armed: boolean;
	armedAtRx: boolean;
	pending: Pending | null;
	held: string | null;
	ownK: number;
	peerK: number;
	share: number;
	/** The newest rx count and carrier, for `current`. */
	seenRx: number | null;
	fired: { at: number; rx: number } | null;
	generation: number;
};

export type StallStatus = Readonly<{
	armed: boolean;
	flowing: boolean;
	share: number;
	lastFire: number | null;
}>;

export class StallWatch {
	private readonly radios = new Map<string, State>();
	private readonly fires: StallFire[] = [];
	private readonly helds: StallHeld[] = [];
	private dropped = 0;
	private ticking = false;
	private closed = false;

	constructor(private readonly deps: StallWatchDeps) {}

	/** The radios of this round. One no longer listed is forgotten. */
	watch(radios: readonly StallRadio[]): void {
		const now = this.deps.now();
		const ids = new Set(radios.map((r) => r.id));
		for (const id of this.radios.keys())
			if (!ids.has(id)) this.radios.delete(id);
		for (const r of radios) {
			const s = this.radios.get(r.id);
			if (s === undefined || s.ifname !== r.ifname) {
				this.radios.set(r.id, fresh(r, now));
				continue;
			}
			// An association change, seen by the round.
			if (r.bssid !== null && r.bssid !== s.bssid) {
				if (s.bssid !== null) s.assocAt = now;
				s.bssid = r.bssid;
			}
		}
	}

	/** One sample of every watched radio; ticks never overlap. */
	async tick(): Promise<void> {
		if (this.ticking || this.closed) return;
		this.ticking = true;
		try {
			await Promise.all(
				[...this.radios.entries()].map(([id, s]) =>
					this.step(id, s).catch(() => undefined),
				),
			);
		} finally {
			this.ticking = false;
		}
	}

	/** Fires since the last drain, oldest first. */
	drain(): { fires: StallFire[]; held: StallHeld[]; dropped: number } {
		const out = {
			fires: this.fires.splice(0),
			held: this.helds.splice(0),
			dropped: this.dropped,
		};
		this.dropped = 0;
		return out;
	}

	/** Nothing was received on the radio since the fire, and it is recent. */
	current(fire: StallFire): boolean {
		const s = this.radios.get(fire.radio);
		if (s === undefined || s.fired === null || s.fired.at !== fire.at)
			return false;
		if (this.deps.now() - fire.at > FIRE_VALID_MS) return false;
		const stream = this.deps.stream();
		if (!stream.on || stream.generation !== fire.generation) return false;
		return s.seenRx === s.fired.rx;
	}

	status(id: string): StallStatus | null {
		const s = this.radios.get(id);
		if (s === undefined) return null;
		return {
			armed: s.armed,
			flowing: s.flowing,
			share: s.share,
			lastFire: Number.isFinite(s.lastFire) ? s.lastFire : null,
		};
	}

	close(): void {
		this.closed = true;
		this.radios.clear();
	}

	private async step(id: string, s: State): Promise<void> {
		const { deps } = this;
		const c = await deps.counters(s.ifname);
		if (this.radios.get(id) !== s) return;
		const carrier = c?.carrier === true;
		if (carrier !== s.carrierWas) {
			if (s.carrierWas !== null) s.assocAt = deps.now();
			s.carrierWas = carrier;
		}
		if (c === undefined || !carrier) {
			if (s.pending !== null) this.hold(id, s, "carrier", deps.now());
			s.pending = null;
			s.lastRx = null;
			s.steadySince = null;
			s.held = null;
			s.armedAtRx = false;
			s.intervals = [];
			s.window = [];
			s.longWindow = [];
			s.armed = false;
			s.flowing = false;
			s.seenRx = null;
			return;
		}
		const pb = await deps.peerBytes(s.ifname);
		if (this.radios.get(id) !== s) return;
		const { rx, tx, txBytes: txb } = c;
		s.seenRx = rx;
		// The sample's time is after the reads, never before a blocked read.
		const now = deps.now();
		const stream = deps.stream();
		if (stream.generation !== s.generation) {
			s.generation = stream.generation;
			s.steadySince = null;
			s.armedAtRx = false;
			if (s.pending !== null) this.holdNow(id, s, "stream-changed", now);
			this.unfire(id, s);
		}
		const gap = s.prevSample !== null && now - s.prevSample > POLL_GAP_MS;
		if (gap && s.lastRx !== null) {
			// Time nobody saw does not count as a stall.
			s.lastRx = rx;
			s.rxAt = now;
			s.txAtRx = tx;
			s.intervals = [];
			s.armedAtRx = this.ownMerit(s, now, stream);
		}
		if (s.lastTx !== null && tx > s.lastTx && s.prevSample !== null && !gap) {
			s.intervals.push({ start: s.prevSample, end: now });
			s.intervals.splice(0, Math.max(0, s.intervals.length - MAX_INTERVALS));
		}
		s.lastTx = tx;
		s.prevSample = now;
		this.rates(s, { at: now, rx, tx, txb, pb });
		if (s.lastRx === null || rx !== s.lastRx) {
			if (s.pending !== null) {
				s.pending = null;
				s.steadySince = s.flowing ? now : null;
			}
			if (s.held !== null) {
				s.held = null;
				// A stall of STALL_MS breaks steadiness: the arm clock restarts.
				if (s.flowing) s.steadySince = now;
			}
			s.lastRx = rx;
			s.rxAt = now;
			s.txAtRx = tx;
			s.intervals = [];
			s.armedAtRx = this.ownMerit(s, now, stream);
		}
		let keep = this.inKeep(s, now);
		const reason = this.disarmReason(
			s,
			now,
			stream,
			s.pending !== null || keep,
		);
		if (reason === "no-stream") {
			s.armedAtRx = false;
			s.steadySince = null;
			keep = false;
			this.unfire(id, s);
		} else if (
			s.steadySince === null &&
			s.flowing &&
			s.pending === null &&
			s.held === null &&
			!keep
		)
			// Flow that never stopped is steady from when the stream runs.
			s.steadySince = now;
		if (s.pending !== null && reason !== null) {
			s.held = reason;
			s.pending = null;
			this.hold(id, s, reason, now);
		}
		if (s.armed && reason !== null) {
			s.armed = false;
			if (!s.flowing) s.steadySince = null;
		} else if (!s.armed && reason === null) s.armed = true;
		const stalledMs = now - s.rxAt;
		const txDuring = tx - s.txAtRx;
		if (stalledMs < STALL_MS || txDuring < 1 || s.held !== null) return;
		if (!s.armed) {
			if (txDuring >= MIN_TX) {
				s.held = reason ?? "not-armed";
				this.hold(id, s, s.held, now);
				s.steadySince = s.flowing ? now : null;
			}
			return;
		}
		// The association as it stands before each await: a change the round
		// makes meanwhile ends the confirmation.
		let assoc = { bssid: s.bssid, at: s.assocAt };
		const station = await deps.station(s.ifname);
		const readEnd = deps.now();
		if (this.radios.get(id) !== s || s.prevSample !== now) return;
		if (s.bssid !== assoc.bssid || s.assocAt !== assoc.at) {
			this.holdNow(id, s, "hold-assoc", now);
			return;
		}
		const inactive = station?.inactiveMs ?? -1;
		s.pending ??= { reads: 0, maxInactive: -1, firstAt: now };
		s.pending.reads += 1;
		s.pending.maxInactive = Math.max(s.pending.maxInactive, inactive);
		const windowOnly =
			keep &&
			(!s.flowing || s.steadySince === null || now - s.steadySince < ARM_MS);
		let path: StallPath | null = null;
		if (inactive >= CONFIRM_MS) {
			if (txDuring >= MIN_TX && !windowOnly) path = "mintx";
			else {
				const lastActive = readEnd - inactive;
				const unacked = s.intervals.some(
					(iv) =>
						iv.start >= lastActive + MARGIN_MS && readEnd - iv.end >= TXWAIT_MS,
				);
				if (unacked) path = "unacked";
			}
		}
		if (path === null || station === null) return;
		// The station is on another access point than the one watched.
		if (s.bssid !== null && station.bssid !== s.bssid) {
			s.assocAt = Math.max(s.assocAt, readEnd);
			this.holdNow(id, s, "hold-assoc", now);
			return;
		}
		// The association: a change the round did not see yet.
		if (station.connectedS !== null && station.connectedS * 1000 < HOLD_MS) {
			s.assocAt = Math.max(s.assocAt, readEnd - station.connectedS * 1000);
			this.holdNow(id, s, "hold-assoc", now);
			return;
		}
		assoc = { bssid: s.bssid, at: s.assocAt };
		const why = await deps.hold(id, s.ifname);
		if (this.radios.get(id) !== s || s.prevSample !== now) return;
		if (s.bssid !== assoc.bssid || s.assocAt !== assoc.at) {
			this.holdNow(id, s, "hold-assoc", now);
			return;
		}
		if (why !== null) {
			this.holdNow(id, s, why, now);
			return;
		}
		const fire: StallFire = {
			radio: id,
			ifname: s.ifname,
			origin: station.bssid,
			path,
			stalledMs: Math.round(stalledMs),
			inactiveMs: inactive,
			txDuring,
			at: now,
			generation: s.generation,
		};
		this.fires.push(fire);
		if (this.fires.length > STALL_MAX_PENDING) {
			this.fires.shift();
			this.dropped += 1;
		}
		s.fired = { at: now, rx };
		s.pending = null;
		s.lastFire = now;
		s.assocAt = now;
		s.armed = false;
		s.armedAtRx = false;
		s.lastRx = null;
		s.prevSample = null;
	}

	/** A fire of a stream that stopped or changed: dropped, and no longer current. */
	private unfire(id: string, s: State): void {
		s.fired = null;
		const kept = this.fires.filter((f) => f.radio !== id);
		this.fires.splice(0, this.fires.length, ...kept);
	}

	private holdNow(id: string, s: State, why: string, now: number): void {
		s.held = why;
		s.pending = null;
		this.hold(id, s, why, now);
	}

	private hold(id: string, s: State, why: string, now: number): void {
		this.helds.push({
			radio: id,
			ifname: s.ifname,
			why,
			stalledMs: Math.round(now - s.rxAt),
			at: now,
		});
		if (this.helds.length > STALL_MAX_PENDING) this.helds.shift();
	}

	private rates(s: State, sample: Sample): void {
		const { at, txb } = sample;
		s.window.push(sample);
		while (s.window.length > 0 && at - (s.window[0] as Sample).at > 1_000)
			s.window.shift();
		s.longWindow.push({ at, txb });
		while (
			s.longWindow.length > 0 &&
			at - (s.longWindow[0] as { at: number }).at > LINK_MS
		)
			s.longWindow.shift();
		const first = s.window[0] as Sample;
		const span = at - first.at;
		if (span < 900) return;
		const rateRx = ((sample.rx - first.rx) * 1000) / span;
		s.ownK = ((txb - first.txb) * 8) / span;
		s.peerK = (Math.max(0, sample.pb - first.pb) * 8) / span;
		s.share = s.ownK + s.peerK > 0 ? s.ownK / (s.ownK + s.peerK) : 1;
		const long = s.longWindow[0] as { at: number; txb: number };
		const lspan = at - long.at;
		const linkK = lspan > 0 ? ((txb - long.txb) * 8) / lspan : 0;
		const flowing =
			s.ownK >= FLOW_KBIT * s.share &&
			linkK >= LINK_KBIT &&
			rateRx >= FLOW_RX_PPS;
		if (flowing === s.flowing) return;
		s.flowing = flowing;
		if (s.pending === null && !this.inKeep(s, at))
			s.steadySince = flowing ? at : null;
	}

	private ownMerit(s: State, now: number, stream: StallStream): boolean {
		return (
			s.armed &&
			stream.on &&
			s.flowing &&
			s.steadySince !== null &&
			now - s.steadySince >= ARM_MS
		);
	}

	private inKeep(s: State, now: number): boolean {
		return s.armedAtRx && s.lastRx !== null && now - s.rxAt < KEEP_MS;
	}

	private disarmReason(
		s: State,
		now: number,
		stream: StallStream,
		pend: boolean,
	): string | null {
		if (!stream.on) return "no-stream";
		if (!s.flowing && !pend) return "no-flow";
		if ((s.steadySince === null || now - s.steadySince < ARM_MS) && !pend)
			return "not-steady";
		if (now - s.assocAt < HOLD_MS) return "hold-assoc";
		if (now - s.lastFire < HOLD_MS) return "hold-fire";
		return null;
	}
}

function fresh(r: StallRadio, now: number): State {
	return {
		ifname: r.ifname,
		bssid: r.bssid,
		carrierWas: null,
		// Like the bench detector's start: a radio just seen is held first.
		assocAt: now,
		lastFire: Number.NEGATIVE_INFINITY,
		lastRx: null,
		rxAt: now,
		txAtRx: 0,
		lastTx: null,
		prevSample: null,
		intervals: [],
		window: [],
		longWindow: [],
		flowing: false,
		steadySince: null,
		armed: false,
		armedAtRx: false,
		pending: null,
		held: null,
		ownK: 0,
		peerK: 0,
		share: 1,
		seenRx: null,
		fired: null,
		generation: 0,
	};
}

/** Parse `iw dev <if> station dump`: the first station, the access point. */
export function parseStallStation(out: string): StallStation | null {
	const bssid = /^Station ([0-9a-fA-F:]{17})/m.exec(out)?.[1];
	const inactive = /^\s*inactive time:\s*(\d+) ms/m.exec(out)?.[1];
	if (bssid === undefined || inactive === undefined) return null;
	const connected = /^\s*connected time:\s*(\d+) seconds/m.exec(out)?.[1];
	return {
		bssid: bssid.toLowerCase(),
		inactiveMs: Number(inactive),
		connectedS: connected === undefined ? null : Number(connected),
	};
}

async function readNumber(path: string): Promise<number | undefined> {
	try {
		const v = (await readFile(path, "utf8")).trim();
		return /^\d+$/.test(v) ? Number(v) : undefined;
	} catch {
		return undefined;
	}
}

/** The production dependencies: sysfs, the IP list and the station table. */
export function defaultStallWatchDeps(
	stream: () => StallStream,
	hold: StallWatchDeps["hold"],
): StallWatchDeps {
	const now = () => performance.now();
	const sys = (ifname: string, name: string) =>
		`/sys/class/net/${argMatch(ID_RE, ifname)}/${name}`;
	let peers: { at: number; names: readonly string[] } | null = null;
	const bond = async (): Promise<readonly string[]> => {
		const at = now();
		if (peers !== null && at - peers.at < PEERS_READ_MS) return peers.names;
		let listed = new Set<string>();
		try {
			if (setup.ips_file)
				listed = ipListAddresses(await readFile(setup.ips_file, "utf8"));
		} catch {
			// No list: no stream, nothing in the bond.
		}
		const names = Object.entries(getNetworkInterfaces())
			.filter(
				([, int]) =>
					(int?.ip !== undefined && listed.has(int.ip)) ||
					(int?.ipv6 !== undefined && listed.has(int.ipv6)),
			)
			.map(([name]) => name);
		peers = { at, names };
		return names;
	};
	return {
		now,
		stream,
		hold,
		counters: async (ifname) => {
			const [carrier, rx, tx, txBytes] = await Promise.all([
				readNumber(sys(ifname, "carrier")),
				readNumber(sys(ifname, "statistics/rx_packets")),
				readNumber(sys(ifname, "statistics/tx_packets")),
				readNumber(sys(ifname, "statistics/tx_bytes")),
			]);
			if (rx === undefined || tx === undefined) return undefined;
			return { carrier: carrier === 1, rx, tx, txBytes: txBytes ?? 0 };
		},
		peerBytes: async (ifname) => {
			const names = (await bond()).filter((n) => n !== ifname);
			const bytes = await Promise.all(
				names.map((n) => readNumber(sys(n, "statistics/tx_bytes"))),
			);
			return bytes.reduce<number>((sum, b) => sum + (b ?? 0), 0);
		},
		station: async (ifname) => {
			try {
				const out = await run(
					"iw",
					["dev", argMatch(ID_RE, ifname), "station", "dump"],
					{ timeout: STATION_TIMEOUT_MS, quiet: true },
				);
				return parseStallStation(out);
			} catch {
				return null;
			}
		},
	};
}
