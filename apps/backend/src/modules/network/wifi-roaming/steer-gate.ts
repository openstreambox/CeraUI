/**
 * Radios that keep the whole box from steering, and what opens it again.
 *
 * A radio is marked when the Wi-Fi client holds another lock than
 * NetworkManager applied, and pending when a roam one of our requests asked
 * for may still come. Both are read again every round, and only a read ends
 * them. Clears and fences do not look here.
 */

import {
	ATTEMPT_STATES,
	classify,
	type Sample,
	sameInstance,
	singleAssociation,
} from "./actuator-rules.ts";
import type { Station } from "./nm-actuator.ts";
import type { Ending, Open } from "./steer-operation.ts";

/** With nothing else to go by, a roam still to come has come within this. */
export const QUEUE_WINDOW_MS = 10_000;
/** A connect waiting behind a scan starts well within this after its end. */
export const AFTER_SCAN_MS = 1_000;

export type GateWhy =
	/** The Wi-Fi client holds another lock than NetworkManager applied. */
	| "lock-mismatch"
	/** Most likely a pin that was being changed while it was read. */
	| "pin-changing"
	/** The client refused a clear of ours. */
	| "set-rejected"
	/** A roam we asked for may still come. */
	| "roam-pending";

type Association = Readonly<{ bssid: string; t: number }> | null;

type Mark = Readonly<{
	station: Station;
	/** The version id it was read under. */
	v: bigint;
	why: Exclude<GateWhy, "roam-pending">;
}>;

type Pending = {
	readonly station: Station;
	/** The association the roam would leave; null when there was none. */
	readonly from: Association;
	/** The BSSID NetworkManager applied when the roam was asked for. */
	readonly lock: string | null;
	window: {
		readonly sinceMs: number;
		/** The last read found a scan running. */
		scanning: boolean;
		/** The first read that found the last seen scan over. */
		scanOverMs: number | null;
	} | null;
};

/** One round's read of a radio. */
export type GateRead = Readonly<{
	station: Station;
	sample: Sample;
	/** The client's `Scanning`, read after the sample; null when unread. */
	scanning: boolean | null;
	/** An operation is open on it, which judges what its own write did. */
	open: boolean;
	nowMs: number;
}>;

/** An operation that is over. */
export type GateEnded = Readonly<{
	radio: string;
	station: Station;
	op: Open["kind"];
	ending: Ending;
	/** Where the operation was to lock or move the radio; null for a clear. */
	target: string | null;
	from: Association;
	/** The version its last read found mismatched; null when none was. */
	mismatch: bigint | null;
}>;

/** The same activation, whichever process the Wi-Fi client is. */
const sameActivation = (a: Station, b: Station) =>
	sameInstance(a.nm, b.nm) && a.activeConnection === b.activeConnection;

const sameAssociation = (a: Association, b: Association) =>
	a === null || b === null ? a === b : a.bssid === b.bssid && a.t === b.t;

export class SteerGate {
	private readonly marks = new Map<string, Mark>();
	private readonly waiting = new Map<string, Pending>();

	/** Why no radio of the box may be moved or locked, and which says so. */
	closed(): Readonly<{ radio: string; why: GateWhy }> | null {
		for (const [radio, m] of this.marks) return { radio, why: m.why };
		for (const radio of this.waiting.keys())
			return { radio, why: "roam-pending" };
		return null;
	}

	/** A roam that one of our requests asked for may still come. */
	get awaiting(): boolean {
		return this.waiting.size > 0;
	}

	/** The client and NetworkManager disagree about this radio's lock. */
	marked(radio: string): boolean {
		return this.marks.has(radio);
	}

	why(radio: string): GateWhy | null {
		return (
			this.marks.get(radio)?.why ??
			(this.waiting.has(radio) ? "roam-pending" : null)
		);
	}

	ended(e: GateEnded): void {
		const { radio, station, ending, target } = e;
		if (ending === "teardown") {
			this.gone(radio);
			return;
		}
		if (e.mismatch !== null)
			this.marks.set(radio, {
				station,
				v: e.mismatch,
				why: ending === "set-rejected" ? ending : "lock-mismatch",
			});
		// A clear asks for no roam: one that was awaited still is.
		if (target !== null && (ending === "ambiguous" || ending === "taken-over"))
			this.pending(radio, station, e.from, target);
	}

	/** A request of ours may still make the radio roam. */
	pending(
		radio: string,
		station: Station,
		from: Association,
		lock: string | null,
	): void {
		this.waiting.set(radio, {
			station,
			from,
			lock,
			window: null,
		});
	}

	/** A live read shows the radio's activation over, or the radio gone. */
	gone(radio: string): void {
		this.marks.delete(radio);
		this.waiting.delete(radio);
	}

	/** A read failed: nothing is known, and the wait starts again. */
	unread(radio: string): void {
		const p = this.waiting.get(radio);
		if (p !== undefined) p.window = null;
	}

	read(radio: string, r: GateRead): void {
		this.readMark(radio, r);
		const p = this.waiting.get(radio);
		if (p !== undefined && this.came(p, r)) this.waiting.delete(radio);
	}

	private readMark(radio: string, r: GateRead): void {
		const c = classify(r.sample);
		const old = this.marks.get(radio);
		if (old !== undefined && !sameActivation(old.station, r.station))
			this.marks.delete(radio);
		if (c.v === null) return;
		const mark = this.marks.get(radio);
		if (c.mismatch) {
			if (r.open) return;
			// Under the same version a refused clear stays one.
			if (mark?.v !== c.v || mark.why === "pin-changing")
				this.marks.set(radio, {
					station: r.station,
					v: c.v,
					why: "lock-mismatch",
				});
			return;
		}
		if (mark?.v !== c.v) this.marks.delete(radio);
		else if (mark.why === "lock-mismatch")
			this.marks.set(radio, { ...mark, why: "pin-changing" });
	}

	/** The roam has run, or cannot run any more. */
	private came(p: Pending, r: GateRead): boolean {
		const { sample } = r;
		if (!sameActivation(r.station, p.station)) return true;
		if (ATTEMPT_STATES.has(sample.state)) return true;
		const c = classify(sample);
		if (c.position !== null) {
			if (!sameAssociation(c.position, p.from)) return true;
			if (c.lock === null || c.lock === c.position.bssid) return true;
		}
		// Another BSSID since then, and the client took it.
		if (c.v !== null && !c.mismatch && sample.a1.bssid !== p.lock) return true;
		return this.waited(p, r);
	}

	/** Ten quiet seconds on the old association, not cut short by a scan. */
	private waited(p: Pending, r: GateRead): boolean {
		const { scanning, nowMs } = r;
		const still = [r.sample.k1, r.sample.k2].every((k) =>
			p.from === null
				? k.length === 0
				: sameAssociation(singleAssociation(k), p.from),
		);
		if (!still || scanning === null) {
			p.window = null;
			return false;
		}
		p.window ??= { sinceMs: nowMs, scanning: false, scanOverMs: null };
		const w = p.window;
		if (w.scanning && !scanning) w.scanOverMs = nowMs;
		w.scanning = scanning;
		return (
			!scanning &&
			nowMs - w.sinceMs >= QUEUE_WINDOW_MS &&
			(w.scanOverMs === null || nowMs - w.scanOverMs >= AFTER_SCAN_MS)
		);
	}
}
