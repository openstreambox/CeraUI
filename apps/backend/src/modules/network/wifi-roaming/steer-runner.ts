/**
 * Carries out what the policy decided: one lock, move or clear at a time,
 * from the decision to the read that shows how it ended.
 *
 * Until the request goes out nothing has happened, and the preparation can be
 * dropped at any await. From the send on, only live reads of the radio end
 * the operation. A radio that loses its link opens an operation of its own,
 * whatever else is open.
 */

import {
	ATTEMPT_STATES,
	afterFence,
	classify,
	type DecidedOn,
	decidedOn,
	owns,
	type ReplyOutcome,
	type Sample,
	type WriteKind,
} from "./actuator-rules.ts";
import type {
	Fresh,
	NmActuator,
	PendingFence,
	PendingWrite,
	RadioIdentity,
	Result,
	Station,
} from "./nm-actuator.ts";
import { type ApSighting, currentSighting } from "./steer-candidates.ts";
import type { SteerGate } from "./steer-gate.ts";
import { type MarkPort, markFirst } from "./steer-mark-first.ts";
import {
	type Ending,
	judge,
	type Open,
	openedBy,
	READ_MS,
	REPLY_MS,
	type Undo,
	waitsFor,
} from "./steer-operation.ts";
import {
	listedFor,
	STALL_SCAN_TAIL_MS,
	type SteerIntent,
	type SteerPolicy,
	type SteerRule,
} from "./steer-policy.ts";
import type { MovePath, ReceiptRefusal } from "./steer-receipt.ts";
import type { FenceBasis, SteerSender } from "./steer-sender.ts";

/** How long a move may wait for its one scan to show the target. */
export const TARGET_WAIT_MS = 10_000;
export const TARGET_READ_MS = 500;
/** After a write NetworkManager refused, the next one waits this long. */
export const REFUSED_WAIT_MS = 1_000;

/** Clears the rounds ask for; those inside an operation go at once. */
const ROUND_CLEARS: ReadonlySet<RunnerRule> = new Set([
	"drift",
	"lifetime",
	"partner-gone",
	"rescue",
	"stall",
	"sweep",
]);

/** A receipt refused for these is tried again with the link out of the bond. */
const MARK_FIRST_AFTER: ReadonlySet<ReceiptRefusal> = new Set([
	"settled",
	"share",
]);

/** A radio of the last round. */
export type RunnerRadio = Readonly<{
	id: string;
	identity: RadioIdentity;
	/** Its active connection in that round. */
	conn: string;
	/** Its network's SSID, as holds are kept by. */
	ssid: string;
}>;

/** Why a write goes out: a rule of the policy, or one of the runner's own. */
export type RunnerRule =
	| SteerRule
	| "flag-off"
	| "link-loss"
	| "restart"
	| "start-sweep"
	| "stop";

export type RunnerEvent =
	| Readonly<{
			event: "sent";
			radio: string;
			rule: RunnerRule;
			op: WriteKind;
			target: string | null;
			mark: boolean;
	  }>
	| Readonly<{ event: "not-sent"; intent: SteerIntent; why: string }>
	| Readonly<{ event: "superseded"; intent: SteerIntent }>
	| Readonly<{ event: "watching"; radio: string; lock: string | null }>
	| Readonly<{ event: "proven"; radio: string; op: WriteKind; replyMs: number }>
	| Readonly<{ event: "fence"; radio: string; count: number }>
	| Readonly<{ event: "undo"; radio: string; cause: Undo }>
	| Readonly<{
			event: "ended";
			radio: string;
			rule: RunnerRule;
			op: WriteKind | "recovery";
			target: string | null;
			undo: Undo | null;
			/** NetworkManager's refusal of the last request. */
			refused: string | null;
			ending: Ending;
			at: string | null;
			/** Where the radio was when the write was admitted. */
			from: Open["from"];
			station: Station;
			afterMs: number;
	  }>;

/** One request that was looked at after its tick. For the journal only. */
export type LookLine = Readonly<{
	path: RunnerRule | Undo;
	op: WriteKind;
	/** "sent", or why not. */
	outcome: string;
	ms: number;
}>;

type Actuator = Pick<
	NmActuator,
	| "applied"
	| "bind"
	| "client"
	| "clientBox"
	| "clientStates"
	| "commit"
	| "confirm"
	| "ended"
	| "fence"
	| "forget"
	| "held"
	| "lastScan"
	| "owned"
	| "prove"
	| "record"
	| "release"
	| "requestScan"
	| "sample"
	| "write"
>;

export interface SteerRunnerDeps {
	readonly actuator: Actuator;
	readonly policy: SteerPolicy;
	readonly sender: Pick<
		SteerSender,
		"fence" | "receipt" | "refresh" | "stream"
	>;
	readonly marks: MarkPort;
	readonly movePath: () => MovePath | "auto";
	/** This process's timers, ms. */
	readonly now: () => number;
	readonly boottimeMs: () => number | undefined;
	readonly monotonicMs: () => number | undefined;
	readonly wait: (ms: number) => Promise<void>;
	/** Whether a radio keeps the box from moving or locking any. */
	readonly gate: Pick<SteerGate, "ended" | "marked"> & {
		readonly closed: () => Readonly<{ why: string }> | null;
	};
	/** Wi-Fi work by a person or another part of the box. */
	readonly wifiWork: () => Readonly<{ quiet: boolean; generation: number }>;
	/** A fresh look: one of them shares its phy with a hotspot, or may. */
	readonly reserved: (radios: readonly RunnerRadio[]) => Promise<boolean>;
	readonly sightings: (s: Station) => Promise<readonly ApSighting[] | null>;
	/** The stall watch's fire on the radio still stands: nothing came in. */
	readonly stallCurrent?: (
		radio: string,
		at?: Readonly<{ bssid: string; t: number }>,
	) => boolean;
	readonly journal: (e: RunnerEvent) => void;
	/** Only writes a line: nothing is decided on it, and no timer moves. */
	readonly looked: (l: LookLine) => void;
	/** Something ended: decide again now. */
	readonly changed: () => void;
}

/** A decision on its way to the send. */
type Prep = {
	readonly intent: SteerIntent;
	readonly generation: number;
	dropped: string | null;
	marked: boolean;
	/** The target as it was last seen. */
	seen: ApSighting | null;
	/**
	 * CLOCK_BOOTTIME ms at which the operation asked for a scan of its own
	 * before the move.
	 */
	scanAskedAt?: number;
};

/** An operation from its request (or the lost link) on. */
type Op = {
	readonly radio: RunnerRadio;
	readonly station: Station;
	readonly rule: RunnerRule;
	readonly target: string | null;
	readonly openedMs: number;
	readonly from: Open["from"];
	readonly marked: boolean;
	kind: WriteKind | "recovery";
	phase: "commit" | "confirm" | "observe";
	write: PendingWrite | null;
	reply: ReplyOutcome | null;
	sentMs: number;
	fences: PendingFence[];
	fencedMs: number;
	/** The write goes to a lock of ours. */
	onOwned: boolean;
	v: bigint;
	lock: string | null;
	committedMs: number | null;
	undo: Undo | null;
	/** The write the client refused, while its clear is on its way. */
	rejected: PendingWrite | null;
	/** A refused clear is not sent again before then. */
	undoAfterMs: number;
	reading: boolean;
};

const urgent = (i: SteerIntent) =>
	i.rule === "rescue" || i.rule === "probe" || i.rule === "stall";

const same = (a: SteerIntent, b: SteerIntent) =>
	a.rule === b.rule &&
	a.op === b.op &&
	a.radio === b.radio &&
	a.conn === b.conn &&
	a.origin === b.origin &&
	a.target === b.target;

export class SteerRunner {
	private radios: ReadonlyMap<string, RunnerRadio> = new Map();
	private prep: Prep | null = null;
	private readonly ops = new Map<string, Op>();
	/** Radios whose request is on its way out right now. */
	private readonly sending = new Set<string>();
	/** The last decision made for each radio while something was open. */
	private readonly slots = new Map<string, SteerIntent>();
	/** Counts clears let through. */
	private clears = 0;
	private clearing = false;
	private stopped: string | null = null;
	private sealed: string | null = null;
	private readonly running = new Set<Promise<unknown>>();

	constructor(private readonly deps: SteerRunnerDeps) {}

	/** The radios of this round. */
	setRadios(radios: readonly RunnerRadio[]): void {
		this.radios = new Map(radios.map((r) => [r.id, r]));
	}

	/** Operations open on the box, a watched recovery included. */
	get openOn(): readonly string[] {
		return [...this.ops.keys()];
	}

	get busy(): boolean {
		return this.ops.size > 0 || this.sending.size > 0;
	}

	/** A request is out that may still be carried out. */
	get requested(): boolean {
		return (
			this.sending.size > 0 ||
			[...this.ops.values()].some((op) => op.phase === "commit")
		);
	}

	/** Why this radio's decision waits, for the status. */
	get preparing(): SteerIntent | null {
		return this.prep?.intent ?? null;
	}

	/** Everything started so far has come to rest (tests). */
	async rest(): Promise<void> {
		while (this.running.size > 0) await Promise.all([...this.running]);
	}

	/** This round's decision. */
	offer(intent: SteerIntent | null): void {
		if (intent?.op === "clear") {
			this.track(this.clear(intent));
			return;
		}
		if (this.stopped !== null) return;
		if (!this.busy && this.prep === null) {
			// What was kept is sent only if this round decides it again.
			for (const kept of this.slots.values())
				if (intent === null || !same(kept, intent)) this.superseded(kept);
			this.slots.clear();
			if (intent !== null) this.begin(intent);
			return;
		}
		if (intent === null) return;
		if (this.prep !== null) {
			if (same(this.prep.intent, intent)) return;
			// Nothing of it has been sent, and a dead link cannot wait for it.
			if (urgent(intent) && !urgent(this.prep.intent)) this.drop("superseded");
		}
		const kept = this.slots.get(intent.radio);
		if (kept !== undefined && !same(kept, intent)) this.superseded(kept);
		this.slots.set(intent.radio, intent);
	}

	/** Nothing new is sent from here on but clears. */
	stop(why: string): void {
		this.stopped = why;
		this.cancel(why);
	}

	/** Nothing at all is sent from here on. */
	seal(why: string): void {
		this.sealed = why;
	}

	/** Give up what has not been sent. */
	cancel(why: string): void {
		this.slots.clear();
		this.drop(why);
	}

	/** A read of a radio with no operation shows its link is lost. */
	lost(radio: RunnerRadio, station: Station, s: Sample): void {
		if (this.ops.has(radio.id) || this.sending.has(radio.id)) return;
		const what = this.lostOf(radio, station, s);
		if (what === null) return;
		if (what === "clear") {
			this.track(this.clearLost(radio, station, s));
			return;
		}
		this.ops.set(radio.id, {
			...this.opening(radio, station, "link-loss", null, null),
			kind: "recovery",
			phase: "observe",
			v: s.a2.v,
			lock: s.a2.bssid,
		});
		this.deps.journal({
			event: "watching",
			radio: radio.id,
			lock: s.a2.bssid,
		});
	}

	/** Read every radio with an operation once and act on what it shows. */
	async step(): Promise<void> {
		await Promise.all([...this.ops.values()].map((op) => this.advance(op)));
	}

	/** How long until `step` is due again; null with nothing open. */
	dueMs(): number | null {
		const now = this.deps.now();
		let due: number | null = null;
		for (const op of this.ops.values()) {
			const ms = op.phase === "observe" ? waitsFor(openOf(op), now) : READ_MS;
			due = due === null ? ms : Math.min(due, ms);
		}
		return due;
	}

	// ── Preparing ───────────────────────────────────────────────────────────

	private track(p: Promise<unknown>): void {
		this.running.add(p);
		void p.finally(() => this.running.delete(p));
	}

	private superseded(intent: SteerIntent): void {
		this.deps.journal({ event: "superseded", intent });
	}

	private drop(why: string): void {
		const p = this.prep;
		if (p === null || p.dropped !== null) return;
		p.dropped = why;
		if (p.marked) this.deps.marks.cancel(p.intent.iface);
	}

	private begin(intent: SteerIntent): void {
		const p: Prep = {
			intent,
			generation: this.deps.wifiWork().generation,
			dropped: null,
			marked: false,
			seen: null,
		};
		this.prep = p;
		this.track(
			this.prepare(p)
				.catch((e: unknown) => `error ${String(e)}`)
				.then((why) => {
					if (this.prep === p) this.prep = null;
					if (why === null) return;
					if (p.marked) this.deps.marks.cancel(intent.iface);
					this.deps.journal({ event: "not-sent", intent, why });
					// What it made way for need not wait for the next round.
					if (p.dropped === "superseded") this.deps.changed();
				}),
		);
	}

	/** Why the preparation is over, or null. */
	private gone(p: Prep): string | null {
		if (p.dropped !== null) return p.dropped;
		const work = this.deps.wifiWork();
		const busy = work.quiet || work.generation !== p.generation;
		return busy ? "wifi-busy" : null;
	}

	/** From the decision to the send; a string says why nothing was sent. */
	private async prepare(p: Prep): Promise<string | null> {
		const { actuator, sender } = this.deps;
		const { intent } = p;
		const radio = this.radios.get(intent.radio);
		// A stall move stands on its own radio: a partner is not needed.
		const other =
			intent.partner === null
				? intent.rule === "stall"
					? null
					: undefined
				: this.radios.get(intent.partner);
		if (radio === undefined || other === undefined) return "radio-gone";
		const pair = other === null ? [radio] : [radio, other];
		const basis = await this.basis(p, radio);
		if (typeof basis === "string") return basis;
		if (intent.op === "move") {
			const why = await this.targetCurrent(p, radio);
			if (why !== null) return why;
		}
		const fresh =
			basis.kind === "idle" ||
			basis.kind === "stall" ||
			(await sender.refresh());
		const gone = this.gone(p);
		if (gone !== null) return gone;
		if (!fresh) return "report-old";

		const clears = this.clears;
		const box = await actuator.clientBox();
		if (box === null) return "client-unreadable";
		const [mine, theirs] = await Promise.all([
			actuator.bind(radio.identity),
			other === null ? null : actuator.bind(other.identity),
		]);
		if (!mine.ok) return mine.reason;
		if (theirs !== null && !theirs.ok) return theirs.reason;
		if (
			mine.value.activeConnection !== intent.conn ||
			(theirs !== null && theirs.value.activeConnection !== other?.conn)
		)
			return "activation-changed";
		const station = theirs?.value ?? null;
		const sampleOther = (): Promise<Result<Sample> | null> =>
			station === null ? Promise.resolve(null) : actuator.sample(station);
		const [s, o, states] = await Promise.all([
			actuator.sample(mine.value),
			sampleOther(),
			actuator.clientStates(box),
		]);
		if (!s.ok) return s.reason;
		if (states === null) return "client-unreadable";
		const fits = (now: Fresh, o: Result<Sample> | null): string | null => {
			if (o !== null && !o.ok) return o.reason;
			if (attempts(now)) return "attempt";
			return this.unfit(
				intent,
				basis,
				now.sample,
				o === null || station === null || other === null
					? null
					: {
							partner: station,
							partnerSample: o.value,
							partnerIface: other.identity.ifname,
						},
			);
		};
		const unfit = fits({ sample: s.value, states }, o);
		if (unfit !== null) return unfit;
		if (await this.deps.reserved(pair)) return "reserved";
		// All of it again after the tick: that is what the request stands on.
		let partner: Result<Sample> | null = { ok: false, reason: "unreadable" };
		let reserved = true;
		let scan: string | null = "scan-unknown";
		let refused: string | null = null;
		const sent = await actuator.write(
			mine.value,
			intent.op === "move"
				? {
						kind: "move",
						target: intent.target ?? "",
						origin: intent.origin ?? "",
					}
				: { kind: "lock" },
			s.value,
			{
				tick: () => {
					refused = this.refusal(p, basis, clears);
					return refused === null;
				},
				look: async () => {
					[partner, reserved, scan] = await Promise.all([
						sampleOther(),
						this.deps.reserved(pair),
						this.scanBusy(p, mine.value),
					]);
				},
				send: (now) => {
					refused =
						fits(now, partner) ??
						(reserved ? "reserved" : null) ??
						scan ??
						this.refusal(p, basis, clears);
					if (refused !== null) return false;
					this.sending.add(radio.id);
					return true;
				},
			},
		);
		this.sending.delete(radio.id);
		if (!sent.ok) {
			const why = refused ?? sent.reason;
			this.noteLook(intent.rule, intent.op, sent.lookMs, why);
			return why;
		}
		const now = this.deps.now();
		const op: Op = {
			...this.opening(
				radio,
				mine.value,
				intent.rule,
				sent.write.target,
				sent.write.origin,
			),
			kind: intent.op,
			marked: p.marked,
			onOwned: owns(actuator.owned(mine.value), s.value.a2),
		};
		this.ops.set(radio.id, op);
		if (this.prep === p) this.prep = null;
		this.follow(op, sent.write, now);
		const boot = this.deps.boottimeMs();
		if (boot !== undefined) this.deps.policy.sent(intent, boot);
		this.deps.journal({
			event: "sent",
			radio: radio.id,
			rule: intent.rule,
			op: intent.op,
			target: sent.write.target,
			mark: p.marked,
		});
		this.noteLook(intent.rule, intent.op, sent.lookMs);
		return null;
	}

	/** The receipt, or what else the request stands on. */
	private async basis(
		p: Prep,
		radio: RunnerRadio,
	): Promise<FenceBasis | string> {
		const { intent } = p;
		const { sender, marks } = this.deps;
		const { state, epoch } = sender.stream;
		if (state === "idle") {
			if (urgent(intent)) return "stream-changed";
			return { kind: "idle", epoch };
		}
		const { iface } = intent;
		if (intent.rule === "stall") {
			// Partner checks are left out at the rescue level only.
			if (this.deps.policy.mode !== "rescue") return "not-rescue";
			// The stream the stall fired in, and no other, while it streams.
			if (state !== "streaming") return "stream-changed";
			if (this.deps.stallCurrent?.(intent.radio) === false) return "recovered";
			return { kind: "stall", epoch };
		}
		if (intent.rule === "rescue") {
			if (intent.dead === null) return "recovered";
			return intent.op === "lock"
				? {
						kind: "rescue-setup",
						epoch,
						trigger: intent.dead,
						partner: iface,
					}
				: { kind: "rescue", epoch, trigger: intent.dead };
		}
		if (intent.rule === "probe") {
			const { outage } = intent;
			if (outage === null) return "outage-over";
			const mover = this.radios.get(intent.mover)?.identity.ifname;
			if (mover === undefined) return "radio-gone";
			return { kind: "probe", epoch, outage, mover };
		}
		if (marks.holding()) return "readmission-hold";
		const path = this.deps.movePath();
		const inBond = sender.receipt({ mover: iface, path: "in-bond" });
		if (path !== "mark-first") {
			if (inBond.ok)
				return { kind: "planned", epoch, baseline: inBond.baseline };
			if (path === "in-bond" || !MARK_FIRST_AFTER.has(inBond.reason))
				return inBond.reason;
		} else if (!inBond.ok && inBond.reason === "first-minute")
			return inBond.reason;
		// The mark asks who else delivers by the age of a report, as a send does.
		const fresh = await sender.refresh();
		const gone = this.gone(p);
		if (gone !== null) return gone;
		if (!fresh) return "report-old";
		p.marked = true;
		const r = await markFirst(
			{
				marks,
				monotonicMs: this.deps.monotonicMs,
				wait: this.deps.wait,
				receipt: (want) => sender.receipt(want),
			},
			iface,
			radio.identity.ifindex,
			() => this.gone(p),
		);
		return r.ok ? { kind: "planned", epoch, baseline: r.baseline } : r.why;
	}

	/** The target was just seen, if need be after the one scan. */
	private async targetCurrent(
		p: Prep,
		radio: RunnerRadio,
	): Promise<string | null> {
		const { actuator, marks } = this.deps;
		const { target } = p.intent;
		const start = this.deps.now();
		let asked = false;
		for (;;) {
			const gone = this.gone(p) ?? this.markLost(p);
			if (gone !== null) return gone;
			const bound = await actuator.bind(radio.identity);
			if (!bound.ok) return bound.reason;
			const aps = await this.deps.sightings(bound.value);
			const boot = this.deps.boottimeMs();
			if (aps === null || boot === undefined) return "unreadable";
			const ap = aps.find((x) => x.bssid === target);
			// It may have failed another radio since it was chosen.
			if (ap !== undefined && this.deps.policy.holds.held(radio.ssid, ap, boot))
				return "target-held";
			// The stall watch's move takes what NetworkManager still lists, as
			// the supplicant would: a scan first costs the time it is there to save.
			const listed =
				ap !== undefined && p.intent.rule === "stall" && listedFor(ap, boot);
			if (ap !== undefined && (listed || currentSighting(ap, boot))) {
				p.seen = ap;
				return null;
			}
			if (!asked) {
				const own = aps.find((x) => x.bssid === p.intent.origin);
				const ssid = ap?.ssid ?? own?.ssid;
				if (ssid === undefined) return "target-gone";
				asked = (await actuator.requestScan(bound.value, ssid)) === "requested";
				if (asked) p.scanAskedAt = boot;
			}
			if (this.deps.now() - start >= TARGET_WAIT_MS) return "target-stale";
			if (p.marked) marks.renew(p.intent.iface);
			await this.deps.wait(TARGET_READ_MS);
		}
	}

	/**
	 * A stall move does not meet a scan: none under way, none it cannot rule
	 * out, and none ended within STALL_SCAN_TAIL_MS but one that ended after
	 * it asked for its own. Other moves: null.
	 */
	private async scanBusy(p: Prep, station: Station): Promise<string | null> {
		if (p.intent.rule !== "stall") return null;
		const { actuator } = this.deps;
		const [client, ended] = await Promise.all([
			actuator.client(station),
			actuator.lastScan(station),
		]);
		if (!client.ok) return "scan-unknown";
		if (client.value.scanning) return "scanning";
		const boot = this.deps.boottimeMs();
		if (ended === null || boot === undefined) return "scan-unknown";
		// Only a scan that ended after the request can be the one it asked for.
		if (p.scanAskedAt !== undefined && ended >= p.scanAskedAt) return null;
		return ended >= 0 && boot - ended < STALL_SCAN_TAIL_MS ? "scanning" : null;
	}

	private markLost(p: Prep): string | null {
		if (!p.marked) return null;
		const m = this.deps.marks.state(p.intent.iface);
		if (m?.state === "ended") return m.reason;
		return m?.withdrawal === "withdrawn" ? null : "mark-gone";
	}

	/** The fresh reads no longer fit the decision. */
	private unfit(
		intent: SteerIntent,
		basis: FenceBasis,
		sample: Sample,
		r: Readonly<{
			partner: Station;
			partnerSample: Sample;
			partnerIface: string;
		}> | null,
	): string | null {
		const { actuator } = this.deps;
		const mine = classify(sample);
		// A position is read only on a settled radio.
		if (mine.position === null) return "not-settled";
		if (mine.position.bssid !== intent.origin) return "origin-moved";
		// A stall move asks nothing of the other radio, at the rescue level only.
		if (intent.rule === "stall") {
			if (this.deps.policy.mode !== "rescue") return "not-rescue";
			// The stall is about the association it was seen in, and no later one.
			return this.deps.stallCurrent?.(intent.radio, mine.position) === false
				? "recovered"
				: null;
		}
		if (r === null) return "radio-gone";
		const theirs = classify(r.partnerSample);
		if (theirs.position === null) return "partner-not-settled";
		const shared = theirs.position.bssid === intent.origin;
		if (intent.rule === "split" && !shared) return "not-shared";
		if (intent.rule === "hold" && shared) return "shared";
		if (intent.op === "lock") return null;
		if (
			theirs.lock !== theirs.position.bssid ||
			!owns(actuator.owned(r.partner), r.partnerSample.a2)
		)
			return "partner-not-locked";
		if (
			basis.kind === "planned" &&
			!basis.baseline.stayers.includes(r.partnerIface)
		)
			return "partner-not-carrying";
		return null;
	}

	/** The last check, in one step with the tick and again with the send. */
	private refusal(p: Prep, basis: FenceBasis, clears: number): string | null {
		const { policy, marks } = this.deps;
		const { intent } = p;
		const gone = this.gone(p);
		if (gone !== null) return gone;
		if (this.busy) return "operation-open";
		const closed = this.deps.gate.closed();
		if (closed !== null) return closed.why;
		if (this.clears !== clears) return "cleared-meanwhile";
		const boot = this.deps.boottimeMs();
		if (boot === undefined) return "clock";
		if (policy.clearDue(intent.radio, boot)) return "clear-due";
		if (
			intent.rule !== "rescue" &&
			intent.rule !== "stall" &&
			policy.cutOff(intent.radio, boot)
		)
			return "cut-off";
		if (
			intent.rule === "stall" &&
			this.deps.stallCurrent?.(intent.radio) === false
		)
			return "recovered";
		const kind =
			intent.op === "lock" ? "lock" : urgent(intent) ? "urgent" : "planned";
		if (!policy.spacing.allows(intent.radio, kind, boot)) return "spacing";
		const net = this.radios.get(intent.radio)?.ssid ?? "";
		if (p.seen !== null && policy.holds.held(net, p.seen, boot))
			return "target-held";
		const lost = this.markLost(p);
		if (lost !== null) return lost;
		if (basis.kind === "planned" && marks.holding()) return "readmission-hold";
		return this.deps.sender.fence(basis);
	}

	// ── Clears ──────────────────────────────────────────────────────────────

	/** A clear goes before whatever relies on that lock and is not sent yet. */
	private admitClear(radio: string): void {
		this.clears += 1;
		const i = this.prep?.intent;
		if (i?.radio === radio || i?.partner === radio) this.drop("lock-cleared");
	}

	/** A clear nothing open asked for. */
	private async clear(intent: SteerIntent): Promise<void> {
		if (this.clearing) return;
		this.clearing = true;
		try {
			const why = await this.clearOf(intent);
			if (why !== null) this.deps.journal({ event: "not-sent", intent, why });
		} catch (e) {
			this.deps.journal({
				event: "not-sent",
				intent,
				why: `error ${String(e)}`,
			});
		} finally {
			this.clearing = false;
		}
	}

	private async clearOf(intent: SteerIntent): Promise<string | null> {
		const { rule, partner, conn, on } = intent;
		const radio = this.radios.get(intent.radio);
		if (radio === undefined) return "radio-gone";
		const other = partner === null ? null : this.radios.get(partner);
		return this.sendClear(rule, radio, other ?? null, conn, on);
	}

	/**
	 * Clear a lock of ours on any radio of the box; why it was not sent, or
	 * null. `box`: the radios it may be paired with.
	 */
	async clearLeft(
		radio: RunnerRadio,
		rule: RunnerRule,
		box: readonly RunnerRadio[] = [...this.radios.values()],
	): Promise<string | null> {
		const partner = box.find((r) => r.id !== radio.id && r.ssid === radio.ssid);
		return this.sendClear(rule, radio, partner ?? null, radio.conn);
	}

	private async sendClear(
		rule: RunnerRule,
		radio: RunnerRadio,
		partner: RunnerRadio | null,
		conn: string,
		/** What a round decided on; the others decide on the read below. */
		on?: DecidedOn,
	): Promise<string | null> {
		const { actuator } = this.deps;
		if (this.sealed !== null) return this.sealed;
		if (this.busy) return "operation-open";
		// At the levels that steer nothing, whoever works on Wi-Fi comes first.
		const before = this.deps.wifiWork();
		const working = () => {
			const work = this.deps.wifiWork();
			return rule === "start-sweep"
				? work.quiet || work.generation !== before.generation
				: // On a radio a hotspot now uses, so does the hotspot command.
					rule === "sweep" && work.quiet;
		};
		if (working()) return "wifi-busy";
		const tooSoon = () => {
			const boot = this.deps.boottimeMs();
			return (
				ROUND_CLEARS.has(rule) &&
				boot !== undefined &&
				!this.deps.policy.spacing.allows(radio.id, "lock", boot)
			);
		};
		if (tooSoon()) return "spacing";
		const bound = await actuator.bind(radio.identity);
		if (!bound.ok) return bound.reason;
		if (bound.value.activeConnection !== conn) return "activation-changed";
		const box = await actuator.clientBox();
		if (box === null) return "client-unreadable";
		const pair = partner === null ? [radio] : [radio, partner];
		// A hotspot command comes first on the radio it uses.
		let reserved = false;
		let asked = before.generation;
		const askReserved = async () => {
			if (!ROUND_CLEARS.has(rule)) return;
			const work = this.deps.wifiWork();
			asked = work.generation;
			reserved = work.quiet && (await this.deps.reserved([radio]));
		};
		const unfit = (now: Fresh): string | null => {
			if (attempts(now, pair)) return "attempt";
			const c = classify(now.sample);
			// Only a restart takes a lock off a radio whose client holds another.
			if (rule !== "restart" && (c.mismatch || this.deps.gate.marked(radio.id)))
				return "lock-mismatch";
			const drifted = c.position !== null && c.position.bssid !== c.lock;
			return rule === "drift" && !drifted ? "no-drift" : null;
		};
		const blocked = () => {
			if (this.busy) return "operation-open";
			const work = this.deps.wifiWork();
			const begun = ROUND_CLEARS.has(rule) && work.quiet;
			if (working() || (begun && work.generation !== asked)) return "wifi-busy";
			return reserved ? "reserved" : tooSoon() ? "spacing" : null;
		};
		await askReserved();
		const states = await actuator.clientStates(box);
		if (states === null) return "client-unreadable";
		const s = await actuator.sample(bound.value);
		if (!s.ok) return s.reason;
		const why = unfit({ sample: s.value, states });
		if (why !== null) return why;
		return this.writeClear(radio, bound.value, s.value, rule, {
			on: on ?? decidedOn(s.value),
			blocked,
			look: askReserved,
			unfit,
		});
	}

	private async clearLost(
		radio: RunnerRadio,
		station: Station,
		s: Sample,
	): Promise<void> {
		// Its own operation, beside any other: only this radio's counts.
		await this.writeClear(radio, station, s, "link-loss", {
			on: decidedOn(s),
			blocked: () =>
				this.ops.has(radio.id) || this.sending.has(radio.id)
					? "operation-open"
					: null,
			unfit: (now) =>
				this.lostOf(radio, station, now.sample) === "clear" ? null : "not-lost",
		}).catch(() => "error");
	}

	private lostOf(radio: RunnerRadio, station: Station, s: Sample) {
		return openedBy(s, {
			owned: owns(this.deps.actuator.owned(station), s.a2),
			closed: this.deps.gate.marked(radio.id),
		});
	}

	private async writeClear(
		radio: RunnerRadio,
		station: Station,
		s: Sample,
		rule: RunnerRule,
		last: Readonly<{
			on: DecidedOn;
			/** Why it may not go now, in one step with the tick and the send. */
			blocked: () => string | null;
			look?: () => Promise<void>;
			/** Why what was read after the tick does not call for it. */
			unfit: (now: Fresh) => string | null;
		}>,
	): Promise<string | null> {
		const { actuator } = this.deps;
		this.admitClear(radio.id);
		let why: string | null = null;
		let position: Open["from"] = null;
		const sent = await actuator.write(
			station,
			{ kind: "clear", on: last.on },
			s,
			{
				tick: () => {
					why = this.sealed ?? last.blocked();
					return why === null;
				},
				look: last.look,
				send: (now) => {
					why = this.sealed ?? last.blocked() ?? last.unfit(now);
					if (why !== null) return false;
					({ position } = classify(now.sample));
					this.sending.add(radio.id);
					return true;
				},
			},
		);
		this.sending.delete(radio.id);
		if (!sent.ok) {
			const refusal = why ?? sent.reason;
			this.noteLook(rule, "clear", sent.lookMs, refusal);
			return refusal;
		}
		const op: Op = {
			...this.opening(radio, station, rule, null, position),
			kind: "clear",
			onOwned: true,
		};
		this.ops.set(radio.id, op);
		this.follow(op, sent.write, this.deps.now());
		const boot = this.deps.boottimeMs();
		if (boot !== undefined) this.deps.policy.spacing.sent(boot);
		this.deps.journal({
			event: "sent",
			radio: radio.id,
			rule,
			op: "clear",
			target: null,
			mark: false,
		});
		this.noteLook(rule, "clear", sent.lookMs);
		return null;
	}

	private noteLook(
		path: LookLine["path"],
		op: WriteKind,
		ms: number | undefined,
		outcome = "sent",
	): void {
		if (ms !== undefined) this.deps.looked({ path, op, outcome, ms });
	}

	// ── Following an open operation ─────────────────────────────────────────

	private opening(
		radio: RunnerRadio,
		station: Station,
		rule: RunnerRule,
		target: string | null,
		from: Open["from"],
	): Op {
		return {
			radio,
			station,
			rule,
			target,
			from,
			openedMs: this.deps.now(),
			marked: false,
			kind: "clear",
			phase: "commit",
			write: null,
			reply: null,
			sentMs: this.deps.now(),
			fences: [],
			fencedMs: 0,
			onOwned: false,
			v: 0n,
			lock: target,
			committedMs: null,
			undo: null,
			rejected: null,
			undoAfterMs: 0,
			reading: false,
		};
	}

	/** A request of this operation went out. */
	private follow(op: Op, w: PendingWrite, now: number): void {
		op.phase = "commit";
		op.write = w;
		op.reply = null;
		op.sentMs = now;
		op.fences = [];
		void w.reply.then((o) => {
			if (op.write !== w) return;
			op.reply = o;
			if (o.kind !== "success") return;
			op.committedMs ??= this.deps.now();
			// Until it is on file, a crash would leave a lock nobody owns.
			this.track(this.recordNow(op));
		});
	}

	private async advance(op: Op): Promise<void> {
		if (op.reading || this.ops.get(op.radio.id) !== op) return;
		op.reading = true;
		try {
			if (op.marked) this.deps.marks.renew(op.radio.identity.ifname);
			if (op.phase === "commit") await this.commit(op);
			if (op.phase === "confirm" && this.open(op)) await this.confirm(op);
			if (op.phase === "observe" && this.open(op)) await this.observe(op);
		} catch {
			// A failed read shows nothing: read again.
		} finally {
			op.reading = false;
		}
	}

	private async recordNow(op: Op): Promise<void> {
		if (op.reading || !this.open(op) || op.phase !== "commit") return;
		op.reading = true;
		try {
			await this.commit(op);
		} catch {
			// Read again at the next step.
		} finally {
			op.reading = false;
		}
	}

	private open(op: Op): boolean {
		return this.ops.get(op.radio.id) === op;
	}

	private async commit(op: Op): Promise<void> {
		const { actuator } = this.deps;
		const w = op.write;
		if (w === null) return;
		if (op.reply?.kind === "refused") {
			this.refused(op);
			return;
		}
		const r = await actuator.applied(op.station);
		if (!r.ok) {
			await this.unreadable(op);
			return;
		}
		const a = r.value;
		const c = actuator.commit(w, a);
		if (c === "teardown") return this.close(op, "teardown");
		if (c === "pending") {
			await this.fenceWhenDue(op, a);
			return;
		}
		if (c === "ours") {
			op.committedMs ??= this.deps.now();
			if ((await actuator.prove(w, a)) !== "proven")
				return this.over(op, "ambiguous");
			if (w.kind !== "clear")
				await actuator.record(op.station, {
					activeConnection: a.activeConnection,
					versionId: a.v,
				});
			// It names a lock that is gone; left there it costs a sweep at most.
			else await actuator.forget(op.station).catch(() => undefined);
			op.v = a.v;
			op.lock = w.target;
			op.kind = w.kind;
			op.phase = "confirm";
			this.deps.journal({
				event: "proven",
				radio: op.radio.id,
				op: w.kind,
				replyMs: this.deps.now() - op.sentMs,
			});
			return;
		}
		const verdict = afterFence(
			w,
			op.fences.map((f) => f.attempt),
			a,
			await actuator.held(),
		);
		if (verdict === "fence-proven") {
			// Nothing of the request can happen any more; a lock that was ours
			// still is, under the version the fence gave it.
			if (op.onOwned)
				await actuator.record(op.station, {
					activeConnection: a.activeConnection,
					versionId: a.v,
				});
			return this.close(op, "not-committed");
		}
		if (verdict === "fence-unproven")
			return op.onOwned
				? this.over(op, "ambiguous")
				: this.close(op, "not-committed");
		await this.over(op, "taken-over");
	}

	/** Without a reply, make the request impossible instead of waiting on. */
	private async fenceWhenDue(
		op: Op,
		a: Parameters<Actuator["fence"]>[2],
	): Promise<void> {
		const now = this.deps.now();
		const since = op.fences.length === 0 ? op.sentMs : op.fencedMs;
		if (now - since < REPLY_MS || this.sealed !== null) return;
		const sent = await this.deps.actuator.fence(
			op.station,
			"timeout",
			a,
			() => this.sealed === null && this.open(op),
		);
		if (!sent.ok) return;
		op.fences.push(sent.fence);
		op.fencedMs = now;
		this.deps.journal({
			event: "fence",
			radio: op.radio.id,
			count: op.fences.length,
		});
	}

	private refused(op: Op): void {
		if (op.undo === null) {
			// The access point has left NetworkManager's list.
			const { reply } = op;
			if (
				op.kind === "move" &&
				reply?.kind === "refused" &&
				reply.reason === "incompatible"
			)
				this.failedMove(op);
			this.close(op, "not-committed");
			return;
		}
		// The clear inside this operation did not happen: look again. What the
		// client refused is still refused, and not over.
		op.undo = null;
		op.write = op.rejected;
		op.phase = op.rejected === null ? "observe" : "confirm";
		op.undoAfterMs = this.deps.now() + REFUSED_WAIT_MS;
	}

	private async confirm(op: Op): Promise<void> {
		const { actuator } = this.deps;
		const w = op.write;
		if (w === null) return;
		const r = await actuator.confirm(op.station, w, op.v);
		if (!r.ok) {
			await this.unreadable(op);
			return;
		}
		switch (r.value.result) {
			case "took":
				op.phase = "observe";
				return;
			case "taken-over":
				return this.over(op, "taken-over");
			case "set-rejected":
				return this.close(op, "set-rejected", undefined, op.v);
			case "rejected": {
				const s = await actuator.sample(op.station);
				if (s.ok) await this.undo(op, "rejected", s.value);
				else await this.unreadable(op);
			}
		}
	}

	private async observe(op: Op): Promise<void> {
		const r = await this.deps.actuator.sample(op.station);
		if (!r.ok) {
			await this.unreadable(op);
			return;
		}
		const j = judge(openOf(op), r.value, this.deps.now());
		if ("end" in j) return this.close(op, j.end, j.at, mismatchOf(r.value));
		if ("clear" in j) await this.undo(op, j.clear, r.value);
	}

	/**
	 * The one clear inside an operation. One that was refused changed nothing,
	 * so a later look may ask for it again.
	 */
	private async undo(op: Op, cause: Undo, s: Sample): Promise<void> {
		if (this.sealed !== null || this.deps.now() < op.undoAfterMs) return;
		const sent = await this.deps.actuator.write(
			op.station,
			{ kind: "clear", on: decidedOn(s) },
			s,
			{
				tick: () => this.sealed === null && this.open(op),
				// The move may have begun during the tick, or the link be back.
				send: (now) =>
					this.sealed === null &&
					this.open(op) &&
					this.calledFor(op, cause, now.sample),
			},
		);
		if (!sent.ok)
			return this.noteLook(cause, "clear", sent.lookMs, sent.reason);
		op.rejected = cause === "rejected" ? op.write : null;
		op.undo = cause;
		op.onOwned = true;
		this.follow(op, sent.write, this.deps.now());
		this.deps.journal({ event: "undo", radio: op.radio.id, cause });
		this.noteLook(cause, "clear", sent.lookMs);
		if (cause === "link-loss" || cause === "off-target") this.failedMove(op);
	}

	/** A newer read still asks for this clear. */
	private calledFor(op: Op, cause: Undo, s: Sample): boolean {
		if (cause === "rejected") return mismatchOf(s) === op.v;
		const j = judge(openOf(op), s, this.deps.now());
		return "clear" in j && j.clear === cause;
	}

	private failedMove(op: Op): void {
		const boot = this.deps.boottimeMs();
		if (boot === undefined || op.target === null) return;
		this.deps.policy.holds.evidence(
			op.radio.ssid,
			op.target,
			{
				association: `${op.station.activeConnection} ${op.from?.t ?? 0}`,
				kind: "failed-move",
			},
			boot,
		);
	}

	/** A read failed: over only if a live read shows the activation is gone. */
	private async unreadable(op: Op): Promise<void> {
		const { actuator } = this.deps;
		if (!(await actuator.ended(op.station))) return;
		if (op.write !== null && !(await actuator.release(op.write))) return;
		this.close(op, "teardown");
	}

	/** Over, with a look at what the client holds now. */
	private async over(op: Op, ending: Ending): Promise<void> {
		const s = await this.deps.actuator.sample(op.station);
		this.close(op, ending, undefined, s.ok ? mismatchOf(s.value) : null);
	}

	private close(
		op: Op,
		ending: Ending,
		at?: string,
		mismatch: bigint | null = null,
	): void {
		if (!this.open(op)) return;
		this.ops.delete(op.radio.id);
		const { policy, marks } = this.deps;
		const boot = this.deps.boottimeMs();
		if (boot !== undefined) {
			if (ending === "cleared") policy.cleared(op.radio.id, boot);
			if (ending === "settled" && op.kind === "move")
				policy.moved(op.radio.id, boot);
		}
		if (op.marked) marks.release(op.radio.identity.ifname);
		this.deps.gate.ended({
			radio: op.radio.id,
			station: op.station,
			op: op.kind,
			ending,
			target: op.target,
			from: op.from,
			mismatch,
		});
		this.deps.journal({
			event: "ended",
			radio: op.radio.id,
			rule: op.rule,
			op: op.kind,
			target: op.target,
			undo: op.undo,
			refused: op.reply?.kind === "refused" ? op.reply.reason : null,
			ending,
			at: at ?? null,
			from: op.from,
			station: op.station,
			afterMs: this.deps.now() - op.openedMs,
		});
		this.deps.changed();
	}
}

/** A radio is in an attempt; `of`: one of these. */
function attempts(now: Fresh, of?: readonly RunnerRadio[]): boolean {
	const states =
		of === undefined
			? [...now.states.values()]
			: of.map((r) => now.states.get(r.identity.ifname) ?? "");
	return states.some((s) => ATTEMPT_STATES.has(s));
}

/** The version a bracketed read found mismatched, or null. */
function mismatchOf(s: Sample): bigint | null {
	const c = classify(s);
	return c.mismatch ? c.v : null;
}

function openOf(op: Op): Open {
	return {
		kind: op.kind,
		conn: op.station.activeConnection,
		v: op.v,
		lock: op.lock,
		from: op.from,
		committedMs: op.committedMs,
	};
}
