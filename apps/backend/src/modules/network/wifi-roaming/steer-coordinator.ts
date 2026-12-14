/**
 * The level that moves radios, put together: once a second it reads every
 * Wi-Fi radio of the box, asks the policy for at most one intent, and hands it
 * to the runner, which checks everything again before anything is sent.
 *
 * It also says why nothing happens (the status) and what did (the journal).
 * Radios the box uses for something else are read too: they keep the box from
 * steering while something is in the way on them, and a lock of ours left on
 * one is taken off.
 *
 * No IO of its own: the actuator, the marks and the clocks come from the
 * wiring, which also says when to run.
 */

import type { SenderStats } from "@ceraui/srtla-send/control";
import type { RoamingReadmission } from "../roaming-move-mark.ts";
import {
	classify,
	decidedOn,
	normalizeBssid,
	owns,
	type Sample,
	type Settings,
	settingsWifi,
} from "./actuator-rules.ts";
import type { NmActuator, Station } from "./nm-actuator.ts";
import type { StallFire } from "./stall-watch.ts";
import {
	type ApSecurity,
	type ApSighting,
	SCAN_HEARD_MS,
	SightingHealth,
	ssidKey,
} from "./steer-candidates.ts";
import { type GateWhy, SteerGate } from "./steer-gate.ts";
import type { MarkPort } from "./steer-mark-first.ts";
import {
	STALL_SCAN_TAIL_MS,
	type SteerDecision,
	type SteerIntent,
	type SteerMode,
	SteerPolicy,
	type SteerRadio,
	type SteerRevive,
	type SteerWorld,
} from "./steer-policy.ts";
import { SteerProbe } from "./steer-probe.ts";
import {
	deadWhileAssociated,
	deliveredAgo,
	deliversSince,
	type ListState,
	type MovePath,
	nothingDelivers,
	type SteerReport,
	sentOn,
} from "./steer-receipt.ts";
import { SteerRestart } from "./steer-restart.ts";
import {
	type Leftover,
	type RetireWhy,
	SteerRetire,
	SteerSweep,
} from "./steer-retire.ts";
import {
	type RunnerEvent,
	type RunnerRadio,
	SteerRunner,
} from "./steer-runner.ts";
import { SteerSender, type StreamView } from "./steer-sender.ts";

/** A radio falling this fast, in dB a second, is fading. */
export const FADING_DB_PER_S = -1;
/** How often a qualified NetworkManager is looked at again. */
export const QUALIFY_MS = 10_000;
/** A move that ended elsewhere this soon after its target was heard. */
export const STALE_SIGHTING_MS = SCAN_HEARD_MS + 3_000;
/** An ACK at most 1 s old belongs to an association at least this old. */
const ASSOCIATED_MS = 1_000;
/** Driver error lines this close together are one fault. */
export const FAULT_BURST_MS = 2_000;

/** An admitted radio as the observer read it this round. */
export type AdmittedRadio = Readonly<{
	ifname: string;
	permanentMac: string;
	/** A hotspot runs on it or its phy; null when that could not be read. */
	reserved: boolean | null;
	/** It is set up as a hotspot, whether or not one runs. */
	hotspotMode: boolean;
	signalDbm: number | null;
	slopeDbPerS: number | null;
}>;

/** What the observer and the registry say this round. */
export type SteerView = Readonly<{
	radios: readonly AdmittedRadio[];
	skipped: readonly Readonly<{ ifname: string; reason: string }>[];
	/** The list of radios is being rebuilt: one missing from it may come back. */
	publishing: boolean;
}>;

export type SteerBlocker =
	| "no-actuator"
	| "nm-unqualified"
	| "no-counter"
	| "no-sender-receipts"
	| "no-supplicant-feed";

/** Why nothing is moved or locked at the moment. */
export type SteerWaiting =
	| SteerBlocker
	| GateWhy
	| "radios-unreadable"
	| "restart"
	| "start-sweep"
	| "admission"
	| "ap-age-unreadable"
	| "wifi-busy"
	| "no-report"
	| "operation-open"
	| "stopped";

/** Why a radio is not moved or locked. */
export const UNSTEERABLE = [
	"eap",
	"hotspot",
	"hotspot-mode",
	"hotspot-unknown",
	"not-admitted",
	"twin",
	"excluded",
	"no-actuator",
] as const;
export type UnsteerableWhy = (typeof UNSTEERABLE)[number];

export type SteerRadioStatus = Readonly<{
	id: string;
	ifname: string;
	lock: SteerRadio["lock"];
	lockBssid: string | null;
	at: string | null;
	unsteerable: UnsteerableWhy | null;
	gate: GateWhy | null;
	/** Its link died where it is: being brought back, or given up on. */
	revive: SteerRevive | null;
}>;

export type SteerStatus = Readonly<{
	waiting: SteerWaiting | null;
	/** The radio that says so, where one does. */
	waitingFor: string | null;
	stream: SteerWorld["stream"];
	radios: readonly SteerRadioStatus[];
	/** Radios whose admission is not known this round. */
	omitted: readonly string[];
	notes: SteerDecision["notes"];
	holds: readonly Readonly<{ net: string; bssid: string; holdMs: number }>[];
	open: readonly string[];
	preparing: Readonly<{ rule: string; op: string; radio: string }> | null;
	/** The last decision that was not sent, since the last one that was. */
	notSent: Readonly<{
		rule: string;
		op: string;
		radio: string;
		why: string;
	}> | null;
	readmissions: readonly RoamingReadmission[];
	/** Scans asked for since the start. */
	scans: number;
	/** Locks of ours that are still there, after a stop or from before a start. */
	leftover: readonly Leftover[];
}>;

/** One line of the journal, without its time. */
export type SteerLine = Readonly<{ event: string }> &
	Readonly<Record<string, unknown>>;

export interface SteerCoordinatorDeps {
	readonly actuator: NmActuator;
	readonly marks: MarkPort & {
		readmissions(): readonly RoamingReadmission[];
	};
	readonly movePath: MovePath | "auto";
	/** Ask the sender for its report; it arrives through `sender.note`. */
	readonly poll: () => Promise<void>;
	readonly stream: () => StreamView;
	readonly lists: (report: SteerReport | undefined) => ListState;
	/** The Wi-Fi client's states and disconnect reasons arrive. */
	readonly feedConnected: () => boolean;
	/** Wi-Fi work by a person or another part of the box. */
	readonly wifiWork: () => Readonly<{ quiet: boolean; generation: number }>;
	/** A fresh look: one of them shares its phy with a hotspot, or may. */
	readonly reserved: (radios: readonly RunnerRadio[]) => Promise<boolean>;
	/** This process's timers, ms. */
	readonly now: () => number;
	readonly boottimeMs: () => number | undefined;
	readonly monotonicMs: () => number | undefined;
	readonly wait: (ms: number) => Promise<void>;
	readonly journal: (line: SteerLine) => void;
	/** A line and nothing else: unlike `journal`, no timer moves with it. */
	readonly record: (line: SteerLine) => void;
	/** Something ended: run a round now. */
	readonly again: () => void;
	/** `rescue`: only the stall watch's moves. Default `steer`. */
	readonly mode?: SteerMode;
	/** The stall watch's fire still stands: nothing came in since. */
	readonly stallCurrent?: (fire: StallFire) => boolean;
}

/** A scan that ended this recently still holds the stall watch. */

/** A radio as read this round. */
type Seen = Readonly<{
	row: RunnerRadio;
	station: Station;
	sample: Sample;
	aps: readonly ApSighting[];
}>;

/** Where a radio settled, until the client says it associated again. */
type Settled = Readonly<{ net: string; bssid: string; association: string }>;

export class SteerCoordinator {
	readonly policy: SteerPolicy;
	readonly gate = new SteerGate();
	readonly sender: SteerSender;
	readonly runner: SteerRunner;
	readonly restart: SteerRestart;
	readonly sweep: SteerSweep;
	private readonly retire: SteerRetire;
	private readonly health = new SightingHealth();

	private known: readonly RunnerRadio[] = [];
	private blocker: SteerBlocker | null = "no-actuator";
	private qualified: { nm: string; atMs: number } | null = null;
	private readonly probe: SteerProbe;
	/** The stall watch's last fire on each radio, while it stands. */
	private readonly stalls = new Map<string, StallFire>();
	/**
	 * At `rescue`, the radios whose link the sender reads as dead, with the AP
	 * they are on and since when: a second way to confirm a stall
	 * (`deadWhileAssociated`). It is read again before a move is sent.
	 */
	private readonly senderStalls = new Map<
		string,
		Readonly<{ iface: string; origin: string; t: number }>
	>();
	private readonly security = new Map<
		string,
		{ conn: string; security: ApSecurity | null }
	>();
	private readonly settled = new Map<string, Settled>();
	/** Counts each radio's associations, as the feed tells them. */
	private readonly completed = new Map<string, number>();
	/** Counts operations that ended. */
	private endings = 0;
	private readonly sightedMs = new Map<string, number>();
	private readonly notSentBy = new Map<string, string>();
	private notSent: SteerStatus["notSent"] = null;
	private scans = 0;
	/** Interface → when its driver last reported a firmware error. */
	private readonly faults = new Map<string, number>();
	/** The radio being reassociated, until its outcome is back. */
	private reattaching: string | null = null;
	/** When each interface was last asked to reassociate (monotonic). */
	private readonly reattachedAt = new Map<string, number>();
	/** Radio → whether it was given up on at the last round. */
	private readonly givenUp = new Map<string, boolean>();
	private lastNotes = "[]";
	private leftover: readonly Leftover[] = [];
	private stopped = false;
	/** The clients' radios that held a lock of ours in the last round. */
	private ownedIds: readonly string[] = [];
	/** Locked by us as the runner last proved it, whatever a round has read. */
	private readonly proven = new Set<string>();
	private view: Pick<
		SteerStatus,
		"waiting" | "waitingFor" | "stream" | "radios" | "omitted" | "notes"
	> = {
		waiting: "no-actuator",
		waitingFor: null,
		stream: "unavailable",
		radios: [],
		omitted: [],
		notes: [],
	};

	constructor(private readonly deps: SteerCoordinatorDeps) {
		const { actuator, now } = deps;
		this.policy = new SteerPolicy({ mode: deps.mode ?? "steer" });
		this.sender = new SteerSender({
			now: deps.monotonicMs,
			poll: deps.poll,
			wait: deps.wait,
			stream: deps.stream,
			lists: deps.lists,
		});
		this.runner = new SteerRunner({
			actuator,
			policy: this.policy,
			sender: this.sender,
			marks: deps.marks,
			movePath: () => deps.movePath,
			now,
			boottimeMs: deps.boottimeMs,
			monotonicMs: deps.monotonicMs,
			wait: deps.wait,
			gate: {
				// What the last round found may have changed on the way to the send.
				closed: () => this.blocked() ?? this.closed(),
				marked: (id) => this.gate.marked(id),
				ended: (e) => {
					this.endings += 1;
					this.gate.ended(e);
					this.restart.ended(e);
				},
			},
			wifiWork: deps.wifiWork,
			reserved: deps.reserved,
			sightings: (s) => this.sightings(s),
			stallCurrent: (radio, at) =>
				this.stallOf(radio) !== null || this.senderStallStands(radio, at),
			journal: (e) => this.note(e),
			looked: (l) => deps.record({ event: "steer-look", ...l }),
			changed: deps.again,
		});
		this.restart = new SteerRestart({
			actuator,
			gate: this.gate,
			patched: (radio) => this.probe.patched(radio),
			clear: (radio) => this.runner.clearLeft(radio, "restart"),
			busy: () => this.runner.busy,
			now,
			journal: (e) => deps.journal({ event: "steer-restart", ...e }),
		});
		this.probe = new SteerProbe({ actuator, now });
		const radios = () => this.box();
		this.sweep = new SteerSweep({
			actuator,
			radios,
			patched: (radio, s) => this.probe.ask(radio, s),
			clear: (radio, box) => this.runner.clearLeft(radio, "start-sweep", box),
			now,
		});
		this.retire = new SteerRetire({
			actuator,
			runner: this.runner,
			stopRestart: () => this.restart.stop(),
			radios,
			now,
			wait: deps.wait,
		});
	}

	// ── The Wi-Fi client's own signals ──────────────────────────────────────

	clientState(ifname: string, state: string | undefined): void {
		// What was settled before this association is over.
		if (state !== "completed") return;
		this.completed.set(ifname, (this.completed.get(ifname) ?? 0) + 1);
		this.settled.delete(ifname);
	}

	/** A disconnect; a negative reason was generated by the radio itself. */
	clientReason(ifname: string, reason: number): void {
		const at = this.settled.get(ifname);
		const now = this.deps.boottimeMs();
		if (at === undefined || now === undefined) return;
		if (reason !== 3 && reason >= 0) return;
		// A radio that leaves because we moved it says nothing about the AP.
		const row = this.known.find((r) => r.identity.ifname === ifname);
		if (reason < 0 && row && this.runner.openOn.includes(row.id)) return;
		this.policy.holds.evidence(
			at.net,
			at.bssid,
			{
				association: at.association,
				kind: reason === 3 ? "reason-3" : "local",
			},
			now,
		);
	}

	clientReset(): void {
		this.settled.clear();
	}

	// ── The stall watch ─────────────────────────────────────────────────────

	/**
	 * The stall watch fired: the AP it stalled on is held, and a round runs
	 * now on it. The watch names radios as the observer does, so the fire is
	 * matched to this box's radio by its interface.
	 */
	stalled(fire: StallFire): void {
		const row = this.known.find((r) => r.identity.ifname === fire.ifname);
		if (row === undefined) {
			this.deps.journal({
				event: "steer-stall",
				...fire,
				dropped: "unknown-radio",
			});
			return;
		}
		this.stalls.set(row.id, fire);
		const at = this.settled.get(fire.ifname);
		const now = this.deps.boottimeMs();
		if (
			at !== undefined &&
			normalizeBssid(at.bssid) === normalizeBssid(fire.origin) &&
			now !== undefined
		)
			this.policy.holds.evidence(
				at.net,
				at.bssid,
				{ association: at.association, kind: "dead" },
				now,
			);
		this.deps.journal({ event: "steer-stall", ...fire });
		this.deps.again();
	}

	/**
	 * Why the stall watch should not fire on the radio now, or null: it
	 * scans or just did, somebody works on Wi-Fi, or an operation is open.
	 */
	async hold(_radio: string, ifname: string): Promise<string | null> {
		const { actuator } = this.deps;
		if (this.runner.busy) return "operation-open";
		if (this.deps.wifiWork().quiet) return "wifi-busy";
		const row = this.known.find((r) => r.identity.ifname === ifname);
		if (row === undefined) return null;
		const bound = await actuator.bind(row.identity);
		if (!bound.ok) return null;
		const [scanned, client] = await Promise.all([
			actuator.lastScan(bound.value),
			actuator.client(bound.value),
		]);
		const boot = this.deps.boottimeMs();
		if (client.ok && client.value.scanning === true) return "scanning";
		if (
			scanned !== null &&
			boot !== undefined &&
			boot - scanned < STALL_SCAN_TAIL_MS
		)
			return "scanning";
		return null;
	}

	/**
	 * The stall the rule `stall` acts on: the watch's fire while it stands,
	 * else at `rescue` the sender's dead trigger on the AP the radio is on,
	 * read from a report sampled in this association. The sender sees a link
	 * it has drained, which the watch no longer can.
	 */
	private stalledOn(
		id: string,
		ifname: string,
		dead: Readonly<{ origin: string; t: number }> | null,
		now: number,
	): Readonly<{ origin: string; at: number }> | null {
		const fire = this.stallOf(id);
		if (fire !== null) return { origin: fire.origin, at: fire.at };
		if (this.policy.mode !== "rescue" || dead === null) {
			this.senderStalls.delete(id);
			return null;
		}
		const known = this.senderStalls.get(id);
		if (known?.origin !== dead.origin || known.t !== dead.t) {
			this.senderStalls.set(id, { iface: ifname, ...dead });
			this.deps.journal({
				event: "steer-stall",
				radio: id,
				ifname,
				origin: dead.origin,
				path: "sender",
				at: now,
			});
		}
		return { origin: dead.origin, at: now };
	}

	/**
	 * The sender's stall on `radio` still stands this instant: it streams, and
	 * its newest report, sampled after the association the stall was seen in
	 * began, still reads the link as dead. Given the radio's fresh position,
	 * that association must still be the one it is in.
	 */
	private senderStallStands(
		radio: string,
		at?: Readonly<{ bssid: string; t: number }>,
	): boolean {
		const s = this.senderStalls.get(radio);
		if (s === undefined) return false;
		const now = this.deps.boottimeMs();
		const mono = this.deps.monotonicMs();
		const stands =
			this.policy.mode === "rescue" &&
			this.sender.state() === "streaming" &&
			now !== undefined &&
			mono !== undefined &&
			(at === undefined || (at.bssid === s.origin && at.t === s.t)) &&
			this.sampledSince(s.t, now, mono) &&
			deadWhileAssociated(this.sender.history, s.iface, mono) !== null;
		if (!stands) this.senderStalls.delete(radio);
		return stands;
	}

	/**
	 * The sender's newest report was sampled after `t` (boottime ms), the
	 * start of an association: what it says is about that association.
	 */
	private sampledSince(t: number, now: number, mono: number): boolean {
		const sampled = this.sender.history.newest?.sampledMs;
		return (
			sampled !== undefined && sampled <= mono && now - (mono - sampled) > t
		);
	}

	/** The radio's fire, while it stands. */
	private stallOf(radio: string): StallFire | null {
		const fire = this.stalls.get(radio);
		if (fire === undefined) return null;
		if (this.deps.stallCurrent?.(fire) === true) return fire;
		this.stalls.delete(radio);
		return null;
	}

	/** A reply of the owned sender, or null when it is gone. */
	senderReply(stats: SenderStats | null): void {
		this.sender.note(stats);
	}

	// ── The round ───────────────────────────────────────────────────────────

	/** Read everything, decide, and hand the decision over. */
	async round(view: SteerView): Promise<void> {
		const rows = await this.box();
		if (rows === null) {
			for (const { id } of this.known) this.gate.unread(id);
			this.policy.unread();
			this.wait("radios-unreadable");
			return;
		}
		this.setRadios(rows);
		await this.qualify(rows);
		const steerable = this.blocker === null || !isNmBlocker(this.blocker);
		if (steerable && !this.stopped) await this.restart.step();
		const seen: Seen[] = [];
		for (const row of rows) {
			const s = await this.look(row);
			if (s !== null) seen.push(s);
		}
		// What an earlier backend asked for has come, or cannot come any more.
		if (
			steerable &&
			!this.stopped &&
			this.restart.closed() === null &&
			!this.gate.awaiting
		)
			await this.sweep.step();
		const now = this.deps.boottimeMs();
		if (now === undefined) this.policy.unread();
		if (now === undefined || this.stopped) return;
		this.decide(view, rows, seen, now);
	}

	/** Only take off what an earlier backend left (no steering). */
	async sweepOnly(): Promise<void> {
		const rows = await this.box();
		if (rows !== null) this.setRadios(rows);
		// Its time passes without a NetworkManager too.
		if (!this.stopped) await this.sweep.step();
	}

	/**
	 * Take every lock of ours off; resolves when that is done or the time is
	 * up. Nothing is sent after it.
	 */
	async stop(why: RetireWhy, budgetMs: number): Promise<void> {
		this.stopped = true;
		this.wait("stopped");
		const known = [...new Set([...this.ownedIds, ...this.proven])];
		this.leftover = await this.retire.begin(why, budgetMs, known);
	}

	/** The sweep alone ends here: what it has not cleared stays. */
	end(): void {
		this.leftover = this.sweep.left;
		this.stopped = true;
		this.runner.stop("stop");
		this.runner.seal("stop");
		this.wait("stopped");
	}

	status(): SteerStatus {
		const { preparing } = this.runner;
		return {
			...this.view,
			holds: this.policy.holds
				.active()
				.map(({ net, bssid, holdMs }) => ({ net, bssid, holdMs })),
			open: this.runner.openOn,
			preparing: preparing === null ? null : slim(preparing),
			notSent: this.notSent,
			readmissions: this.deps.marks.readmissions(),
			scans: this.scans,
			leftover: this.stopped ? this.leftover : this.sweep.left,
		};
	}

	/** Every activated Wi-Fi radio of the box now. */
	private async box(): Promise<RunnerRadio[] | null> {
		const radios = await this.deps.actuator.wifiRadios();
		return (
			radios?.map((r) => ({
				id: `${r.identity.permMac}#${r.identity.ifindex}`,
				identity: r.identity,
				conn: r.activeConnection,
				ssid: ssidKey(r.ssid),
			})) ?? null
		);
	}

	private setRadios(rows: readonly RunnerRadio[]): void {
		const here = new Set(rows.map((r) => r.id));
		for (const { id, identity } of this.known)
			if (!here.has(id)) {
				this.gate.gone(id);
				this.probe.gone(id);
				this.security.delete(id);
				this.settled.delete(identity.ifname);
			}
		this.known = rows;
		this.runner.setRadios(rows);
		this.restart.setRadios(rows);
	}

	private closed(): Readonly<{ why: string; radio: string | null }> | null {
		return this.restart.closed() ?? this.gate.closed();
	}

	/** Whether this NetworkManager and this box can do it at all. */
	private async qualify(rows: readonly RunnerRadio[]): Promise<void> {
		const { actuator, now } = this.deps;
		const stations: { id: string; s: Station }[] = [];
		for (const { id, identity } of rows) {
			const bound = await actuator.bind(identity);
			if (bound.ok) stations.push({ id, s: bound.value });
		}
		const [first] = stations;
		if (first === undefined) return;
		const nm = JSON.stringify(first.s.nm);
		const due = (last: { nm: string; atMs: number } | null) =>
			last === null || last.nm !== nm || now() - last.atMs >= QUALIFY_MS;
		if (due(this.qualified)) {
			const q = await actuator.qualification();
			this.qualified = { nm, atMs: now() };
			this.blocker = !q.qualified
				? "nm-unqualified"
				: q.counter
					? null
					: "no-counter";
		}
		if (this.blocker === "nm-unqualified" || this.blocker === "no-counter")
			return;
		let any = false;
		for (const { id, s } of stations)
			any = (await this.probe.ask(id, s)) || any;
		this.blocker = any ? this.softBlocker() : "no-actuator";
	}

	private blocked(): Readonly<{ why: SteerBlocker }> | null {
		const why =
			this.blocker !== null && isNmBlocker(this.blocker)
				? this.blocker
				: this.softBlocker();
		return why === null ? null : { why };
	}

	private softBlocker(): SteerBlocker | null {
		if (this.sender.complete === false) return "no-sender-receipts";
		return this.deps.feedConnected() ? null : "no-supplicant-feed";
	}

	/** One radio's reads, and what the gate and the runner make of them. */
	private async look(row: RunnerRadio): Promise<Seen | null> {
		const { actuator, now } = this.deps;
		const { id } = row;
		const { ifname } = row.identity;
		const bound = await actuator.bind(row.identity);
		if (!bound.ok || bound.value.activeConnection !== row.conn) {
			this.gate.unread(id);
			return null;
		}
		const station = bound.value;
		const before = {
			endings: this.endings,
			open: this.runner.openOn.includes(id),
			judged: this.restart.done(id),
			completed: this.completed.get(ifname),
		};
		const read = await actuator.sample(station);
		if (!read.ok) {
			this.gate.unread(id);
			return null;
		}
		const sample = read.value;
		const client =
			this.gate.why(id) === "roam-pending"
				? await actuator.client(station)
				: null;
		// Read before an operation ended, it does not show how that ended.
		if (before.judged && this.endings === before.endings)
			this.gate.read(id, {
				station,
				sample,
				scanning: client?.ok ? client.value.scanning : null,
				open: before.open || this.runner.openOn.includes(id),
				nowMs: now(),
			});
		if (this.endings === before.endings && !this.stopped)
			this.runner.lost(row, station, sample);
		const { position } = classify(sample);
		if (position !== null && this.completed.get(ifname) === before.completed)
			this.settled.set(ifname, {
				net: row.ssid,
				bssid: position.bssid,
				association: `${position.bssid} ${position.t}`,
			});
		const aps = (await this.sightings(station)) ?? [];
		const boot = this.deps.boottimeMs();
		const scanned = await actuator.lastScan(station);
		if (boot !== undefined) {
			if (scanned !== null) this.health.scanned(id, scanned, boot);
			this.health.saw(aps, boot);
		}
		return { row, station, sample, aps };
	}

	private async sightings(s: Station): Promise<ApSighting[] | null> {
		const aps = await this.deps.actuator.accessPoints(s);
		const scan = await this.deps.actuator.ownScan(s);
		const now = this.deps.boottimeMs();
		for (const ap of aps ?? [])
			this.sightedMs.set(ap.bssid, ap.lastSeen * 1000);
		for (const [bssid, seen] of this.sightedMs)
			if (now === undefined || seen > now || now - seen > STALE_SIGHTING_MS)
				this.sightedMs.delete(bssid);
		return (
			aps?.map((ap) => {
				return {
					bssid: ap.bssid,
					ssid: ap.ssid,
					security: ap.security,
					strength: ap.strength,
					frequency: ap.frequency,
					lastSeenS: ap.lastSeen,
					scan,
				};
			}) ?? null
		);
	}

	private decide(
		view: SteerView,
		rows: readonly RunnerRadio[],
		seen: readonly Seen[],
		now: number,
	): void {
		const { deps, policy, runner, sender } = this;
		const mono = deps.monotonicMs();
		const omitted: string[] = [];
		const radios: SteerRadio[] = [];
		const statuses: SteerRadioStatus[] = [];
		for (const s of seen) {
			const why =
				admissionOf(view, s) ??
				(this.probe.patched(s.row.id) === true ? null : "no-actuator");
			if (why === "unknown") {
				omitted.push(s.row.id);
				continue;
			}
			const r = this.radioOf(view, s, why, now, mono);
			radios.push(r);
			statuses.push({
				id: r.id,
				ifname: r.iface,
				lock: r.lock,
				lockBssid: r.lockBssid,
				at: r.at,
				unsteerable: why,
				gate: this.gate.why(r.id),
				revive: null,
			});
		}
		this.ownedIds = radios.filter((r) => r.lock === "owned").map((r) => r.id);
		const stream = sender.state();
		const streaming = stream === "streaming" && mono !== undefined;
		const wifiBusy = deps.wifiWork().quiet;
		const agesReadable = !this.health.unreadable(now);
		const ifaces = new Set(radios.map((r) => r.iface));
		// A radio gone from the box takes its sender stall with it.
		for (const id of this.senderStalls.keys())
			if (!radios.some((r) => r.id === id)) this.senderStalls.delete(id);
		const newest = sender.history.newest;
		const closed = this.closed();
		const missing = omitted.length > 0 || seen.length < rows.length;
		const waiting: SteerWaiting | null =
			this.blocker ??
			(closed?.why as SteerWaiting | undefined) ??
			(!this.sweep.passed
				? "start-sweep"
				: omitted.length > 0
					? "admission"
					: missing
						? "radios-unreadable"
						: null);
		const world: SteerWorld = {
			now,
			stream,
			radios,
			wifiBusy,
			steeringOpen: waiting === null,
			repairsOpen: !runner.busy,
			outage: streaming ? nothingDelivers(sender.history, mono) : null,
			thirdLinkDelivers:
				streaming &&
				(newest?.links.some(
					(l) =>
						l.iface !== null &&
						!ifaces.has(l.iface) &&
						deliveredAgo(newest, l.iface, mono) !== null,
				) ??
					false),
			agesReadable,
		};
		const decision = policy.decide(world);
		this.view = {
			waiting:
				waiting ??
				(!agesReadable
					? "ap-age-unreadable"
					: wifiBusy
						? "wifi-busy"
						: stream === "unavailable"
							? "no-report"
							: runner.busy
								? "operation-open"
								: null),
			waitingFor: waiting === closed?.why ? (closed?.radio ?? null) : null,
			stream,
			radios: statuses,
			omitted,
			notes: decision.notes,
		};
		const notes = JSON.stringify(decision.notes);
		if (notes !== this.lastNotes) {
			this.lastNotes = notes;
			deps.journal({ event: "steer-notes", notes: decision.notes });
		}
		this.view = {
			...this.view,
			radios: statuses.map((st) => {
				const revive = policy.revived(st.id);
				if (revive === "given-up" && this.givenUp.get(st.id) !== true)
					deps.journal({ event: "steer-revive-given-up", radio: st.id });
				this.givenUp.set(st.id, revive === "given-up");
				return { ...st, revive };
			}),
		};
		runner.offer(decision.intent);
		for (const id of decision.scans) this.ask(id, seen);
		for (const id of decision.revive) this.reattach(id, seen);
	}

	/**
	 * Reassociate a radio where it is; what came of it goes to the journal. One
	 * at a time, and only while another link delivers, read again here: the
	 * policy decided on the report the round started with.
	 */
	private reattach(id: string, seen: readonly Seen[]): void {
		if (this.reattaching !== null) return;
		const s = seen.find((x) => x.row.id === id);
		const mono = this.deps.monotonicMs();
		if (s === undefined || mono === undefined) return;
		const ifname = s.row.identity.ifname;
		const others = seen.some(
			(x) =>
				x.row.identity.ifname !== ifname &&
				this.delivers(x.row.identity.ifname, mono),
		);
		if (!others) {
			this.deps.journal({ event: "steer-reattach-held", radio: id, ifname });
			return;
		}
		this.reattaching = id;
		this.reattachedAt.set(ifname, mono);
		void this.deps.actuator
			.reattach(s.station)
			.then((outcome) =>
				this.deps.journal({
					event: "steer-reattach",
					radio: id,
					ifname,
					outcome,
				}),
			)
			.finally(() => {
				this.reattaching = null;
			});
	}

	/** Delivers now, counting only what was confirmed after its last reassociation. */
	private delivers(ifname: string, mono: number): boolean {
		return deliversSince(
			this.sender.history.newest,
			ifname,
			mono,
			this.reattachedAt.get(ifname) ?? Number.NEGATIVE_INFINITY,
		);
	}

	/**
	 * A driver reported a firmware error on this interface. The lines of one
	 * error come together: the first of them is the fault.
	 */
	fault(ifname: string, device: string, ageMs = 0): void {
		const now = this.deps.boottimeMs();
		if (now === undefined) return;
		const at = now - ageMs;
		const last = this.faults.get(ifname);
		if (last !== undefined && at - last < FAULT_BURST_MS) return;
		this.faults.set(ifname, at);
		this.deps.journal({ event: "steer-driver-fault", ifname, device });
		this.deps.again();
	}

	private ask(id: string, seen: readonly Seen[]): void {
		const s = seen.find((x) => x.row.id === id);
		if (s === undefined) return;
		const { ssid } = settingsWifi(s.sample.a2.settings);
		void this.deps.actuator.requestScan(s.station, ssid).then((r) => {
			if (r === "requested") this.scans += 1;
		});
	}

	private radioOf(
		view: SteerView,
		s: Seen,
		unsteerable: UnsteerableWhy | null,
		now: number,
		mono: number | undefined,
	): SteerRadio {
		const { sender, policy } = this;
		const { row, station, sample } = s;
		const { id, identity } = row;
		const iface = identity.ifname;
		const c = classify(sample);
		const at = c.position?.bssid ?? null;
		const own = s.aps.find((ap) => ap.bssid === at);
		if (own !== undefined)
			this.security.set(id, { conn: row.conn, security: own.security });
		const net = settingsWifi(sample.a2.settings);
		const admitted = viewOf(view, s);
		let dead: SteerRadio["dead"] = null;
		let ofThis: Readonly<{ origin: string; t: number }> | null = null;
		if (c.position !== null && mono !== undefined) {
			const { bssid, t } = c.position;
			if (sender.state() === "streaming")
				dead = deadWhileAssociated(sender.history, iface, mono);
			// A report sampled before this association began says nothing of it.
			if (dead !== null && this.sampledSince(t, now, mono)) {
				ofThis = { origin: bssid, t };
				policy.holds.evidence(
					row.ssid,
					bssid,
					{ association: `${bssid} ${t}`, kind: "dead" },
					now,
				);
			} else if (dead === null) {
				const ago = deliveredAgo(sender.history.newest, iface, mono);
				if (ago !== null && now - t >= Math.max(ASSOCIATED_MS, ago))
					policy.holds.delivered(row.ssid, bssid, now);
			}
		}
		const { bssid: lockBssid } = sample.a2;
		const known = this.security.get(id);
		return {
			id,
			iface,
			conn: row.conn,
			net: `${row.ssid} ${net.keyMgmt}`,
			network: {
				ssid: net.ssid,
				security: known?.conn === row.conn ? known.security : null,
				band: net.band,
				channel: net.channel,
			},
			steerable: unsteerable === null,
			hotspot: unsteerable?.startsWith("hotspot") ?? false,
			lock:
				this.gate.marked(id) || c.mismatch
					? "fixed"
					: lockBssid === null
						? "free"
						: owns(this.deps.actuator.owned(station), sample.a2)
							? "owned"
							: "fixed",
			lockBssid,
			at,
			on: decidedOn(sample),
			aps: s.aps,
			signalDbm: admitted?.signalDbm ?? null,
			fading: (admitted?.slopeDbPerS ?? 0) <= FADING_DB_PER_S,
			sent: sentOn(sender.history, iface),
			dead,
			delivers: mono !== undefined && this.delivers(iface, mono),
			fault: this.faults.get(iface) ?? null,
			stalled: this.stalledOn(id, iface, ofThis, now),
		};
	}

	private wait(waiting: SteerWaiting): void {
		this.view = { ...this.view, waiting, waitingFor: null };
	}

	// ── The journal ─────────────────────────────────────────────────────────

	private note(e: RunnerEvent): void {
		const { journal } = this.deps;
		switch (e.event) {
			case "not-sent":
				this.noteNotSent(e.intent, e.why);
				return;
			case "superseded":
				journal({ event: "steer-superseded", ...slim(e.intent) });
				return;
			case "ended": {
				const { event: _, station: __, ...rest } = e;
				journal({ event: "steer-ended", ...rest });
				this.noteStale(e);
				return;
			}
			case "sent": {
				const { event: _, ...rest } = e;
				this.notSent = null;
				this.notSentBy.clear();
				journal({ event: "steer-sent", ...rest });
				return;
			}
			case "proven":
				if (e.op === "clear") this.proven.delete(e.radio);
				else this.proven.add(e.radio);
				journal({ ...e, event: "steer-proven" });
				return;
			default: {
				const { event, ...rest } = e;
				journal({ event: `steer-${event}`, ...rest });
			}
		}
	}

	/** The same refusal every second is one line. */
	private noteNotSent(intent: SteerIntent, refusal: string): void {
		const why =
			refusal === "list" && this.sender.lists().adoptedMs === null
				? "list-unadopted"
				: refusal;
		const line = { ...slim(intent), why };
		this.notSent = line;
		const key = `${intent.rule} ${intent.op} ${intent.radio}`;
		if (this.notSentBy.get(key) === why) return;
		this.notSentBy.set(key, why);
		this.deps.journal({ event: "steer-not-sent", ...line });
	}

	/** It was taken as just seen, and the move there did not end there. */
	private noteStale(e: Extract<RunnerEvent, { event: "ended" }>): void {
		const now = this.deps.boottimeMs();
		const { target, refused } = e;
		if (now === undefined || target === null || e.from?.bssid === target)
			return;
		if (
			refused !== "incompatible" &&
			e.undo !== "link-loss" &&
			e.undo !== "off-target"
		)
			return;
		const seen = this.sightedMs.get(target);
		if (seen === undefined || now - seen > STALE_SIGHTING_MS) return;
		this.deps.journal({
			event: "stale-sighting",
			radio: e.radio,
			target,
			seenAgoMs: now - seen,
		});
	}
}

const isNmBlocker = (b: SteerBlocker) =>
	b === "no-actuator" || b === "nm-unqualified" || b === "no-counter";

const slim = ({ rule, op, radio, target, origin }: SteerIntent) => ({
	rule,
	op,
	radio,
	target,
	origin,
});

function viewOf(view: SteerView, { row }: Pick<Seen, "row">) {
	const { ifname, permMac } = row.identity;
	return view.radios.find(
		(r) => r.ifname === ifname && normalizeBssid(r.permanentMac) === permMac,
	);
}

/** Why a radio is left alone; `unknown` when the box cannot tell this round. */
function admissionOf(
	view: SteerView,
	s: Seen,
): UnsteerableWhy | "unknown" | null {
	const r = viewOf(view, s);
	if (r === undefined) {
		const skip = view.skipped.find(
			(x) => x.ifname === s.row.identity.ifname,
		)?.reason;
		if (skip === "twin" || skip === "excluded") return skip;
		return skip === "not-admitted" && !view.publishing
			? "not-admitted"
			: "unknown";
	}
	if (r.reserved === true) return "hotspot";
	if (r.hotspotMode) return "hotspot-mode";
	if (r.reserved === null) return "hotspot-unknown";
	return eapOf(s.sample.a2.settings) ? "eap" : null;
}

const eapOf = (s: Settings) => settingsWifi(s).eap;
