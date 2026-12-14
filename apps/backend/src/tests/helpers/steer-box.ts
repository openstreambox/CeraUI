/**
 * A whole box for the level that moves radios: two client radios on the
 * NetworkManager model, a sender with three links, the rounds and timers as
 * the wiring runs them, and a check of every request that goes out.
 */

import { expect } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";
import {
	ATTEMPT_STATES,
	FENCE_KEY,
	PROBE_VERSION_ID,
	type Settings,
} from "../../modules/network/wifi-roaming/actuator-rules.ts";
import {
	createNmActuator,
	type OwnedStore,
} from "../../modules/network/wifi-roaming/nm-actuator.ts";
import {
	type AdmittedRadio,
	SteerCoordinator,
	type SteerCoordinatorDeps,
	type SteerLine,
	type SteerView,
} from "../../modules/network/wifi-roaming/steer-coordinator.ts";
import type { ListState } from "../../modules/network/wifi-roaming/steer-receipt.ts";
import type { RunnerRadio } from "../../modules/network/wifi-roaming/steer-runner.ts";
import type { StreamView } from "../../modules/network/wifi-roaming/steer-sender.ts";
import {
	type ModelDevice,
	NmV1Model,
	settingBssid,
	userData,
} from "./nm-v1-model.ts";
import { FakeMarks, ID, O, X, Y } from "./steer-rig.ts";

const TICK_MS = 50;
/** How long the client takes from NetworkManager's order to the new AP. */
const ROAM_MS = 150;
const SCAN_MS = 2_000;

export type Iface = "wlan0" | "wlan1";

type Link = {
	iface: string;
	ip: string;
	incarnation: number;
	/** Originals a second. */
	rate: number;
	sent: number;
	acked: number;
	ackedAt: number;
};

type Hooks = Partial<
	Pick<SteerCoordinatorDeps, "movePath" | "mode" | "stallCurrent">
>;

export class Box {
	readonly nm: NmV1Model;
	readonly counter: ModelDevice;
	readonly r0: ModelDevice;
	readonly r1: ModelDevice;
	readonly act;
	readonly co: SteerCoordinator;
	readonly marks = Object.assign(new FakeMarks(), {
		readmissions: () => this.out,
	});
	out: { ifname: string; slow: boolean }[] = [];
	readonly lines: SteerLine[] = [];
	ownedText: string | null;
	feed = true;
	work = { quiet: false, generation: 0 };
	/** Interfaces on a phy with a hotspot. */
	readonly reserved = new Set<string>();
	view: {
		radios: Map<string, Partial<AdmittedRadio> | null>;
		skipped: { ifname: string; reason: string }[];
		publishing: boolean;
	} = { radios: new Map(), skipped: [], publishing: false };
	stream: StreamView = { state: "idle", epoch: 0 };
	lists: ListState = { adoptedMs: 0, pending: false };
	/** The sender's replies have the fields of the delivery report. */
	fields = true;
	/** The sender still takes a sample every second. */
	sampling = true;
	readonly dead = new Set<string>();
	links: Link[] = [
		{ iface: "wlan0", ip: "192.0.2.10", rate: 40 },
		{ iface: "wlan1", ip: "192.0.2.11", rate: 20 },
		{ iface: "usb0", ip: "192.0.2.12", rate: 300 },
	].map((l) => ({ ...l, incarnation: 1, sent: 0, acked: 0, ackedAt: 0 }));
	private sample: SenderStats | null = null;
	private sampledAt = 0;
	/** What the radios hear: strength, or null for out of range. */
	readonly air = new Map<string, number | null>([
		[O, 80],
		[X, 80],
		[Y, 80],
	]);
	/** NetworkManager sees an access point only when a scan ran. */
	scanToSee = false;
	/** How long a scan takes; an access point is heard early in it. */
	scanMs = SCAN_MS;
	/** The scan ends without having heard anything. */
	scanHears = true;
	private scansSeen = 0;
	private readonly scanning = new Set<ModelDevice>();
	private againDue = false;
	private roundDue = 0;
	private stepped = 0;
	private waiters: { at: number; run: () => void }[] = [];
	private agenda: { at: number; run: () => void }[] = [];
	private roamsAt: number | null = null;
	stopped = false;
	readonly wrong: string[] = [];
	private lastSentAt = Number.NEGATIVE_INFINITY;

	constructor(
		at0: string = O,
		at1: string = O,
		readonly before: Box | null = null,
		hooks: Hooks = {},
	) {
		const aps = [O, X, Y];
		const wifi = (iface: Iface, at: string) =>
			this.nm.addWifi({
				iface,
				permMac: ID[iface]?.permMac ?? "",
				ifindex: ID[iface]?.ifindex ?? 0,
				aps,
				at,
			});
		this.nm = before?.nm ?? new NmV1Model();
		this.counter = before?.counter ?? this.nm.addCounter();
		this.r0 = before?.r0 ?? wifi("wlan0", at0);
		this.r1 = before?.r1 ?? wifi("wlan1", at1);
		this.ownedText = before?.ownedText ?? null;
		const store: OwnedStore = {
			read: async () => this.ownedText,
			write: async (t) => {
				this.ownedText = t;
			},
		};
		let n = before === null ? 0 : 0x10000;
		this.act = createNmActuator({
			transport: this.nm.transport,
			instance: before === null ? "c0ffee01" : "c0ffee02",
			run: this.nm.iw,
			now: () => this.nm.now,
			boottimeMs: () => this.nm.now,
			readIfindex: (i) => this.nm.sysfsIfindex(i),
			readProcessStart: (pid) => this.nm.processStarts.get(pid) ?? null,
			readBootId: () => this.nm.bootId,
			readProcessExe: (pid) => this.nm.exe(pid),
			readInstalledVersion: async () => this.nm.packageVersion,
			owned: store,
			nonce: () => {
				n += 1;
				return n.toString(16).padStart(32, "0");
			},
		});
		this.co = new SteerCoordinator({
			actuator: this.act,
			marks: this.marks,
			movePath: hooks.movePath ?? "in-bond",
			mode: hooks.mode ?? "steer",
			stallCurrent: hooks.stallCurrent ?? (() => true),
			poll: async () => this.reply(),
			stream: () => this.stream,
			lists: () => this.lists,
			feedConnected: () => this.feed,
			wifiWork: () => this.work,
			reserved: async (radios: readonly RunnerRadio[]) =>
				radios.some((r) => this.reserved.has(r.identity.ifname)),
			now: () => this.nm.now,
			boottimeMs: () => this.nm.now,
			monotonicMs: () => this.nm.now,
			wait: (ms) =>
				new Promise((run) =>
					this.waiters.push({ at: this.nm.now + ms, run: () => run() }),
				),
			record: (l) => void this.lines.push(l),
			journal: (l) => {
				this.lines.push(l);
				if (l.event === "steer-sent") this.lastSentAt = this.nm.now;
			},
			again: () => {
				this.againDue = true;
			},
		});
		this.nm.beforeEach = (call) => {
			if (call.member !== "Reapply") return;
			const [settings, v] = (call.args ?? []) as unknown as [Settings, bigint];
			this.check(call.path, settings, BigInt(v));
		};
		this.roundDue = this.nm.now;
	}

	// ── What a request must never do ────────────────────────────────────────

	private bad(what: string): void {
		this.wrong.push(`${this.nm.now}: ${what}`);
	}

	private check(path: string, settings: Settings, v: bigint): void {
		const d = this.nm.devices.get(path);
		if (d === undefined || d.kind !== "wifi" || d.applied === null) return;
		if (v === PROBE_VERSION_ID) return;
		const was = settingBssid(d.applied);
		const next = settingBssid(settings);
		if (was === next) {
			const fence = userData(settings).get(FENCE_KEY);
			if (fence === userData(d.applied).get(FENCE_KEY))
				this.bad(`${d.iface}: neither a lock, a clear nor a fence`);
			return;
		}
		const file = JSON.parse(this.ownedText ?? "{}");
		const owned = (x: ModelDevice) => {
			const p = file.devices?.[x.path];
			return (
				p?.versionId === x.v.toString() && p?.activeConnection === x.active
			);
		};
		if (next === null) {
			if (v === d.v && !owned(d))
				this.bad(`${d.iface}: cleared a foreign lock`);
			return;
		}
		// A lock or a move.
		const other = d === this.r0 ? this.r1 : this.r0;
		const here = this.nm.position(d);
		const there = this.nm.position(other);
		const move = next !== here;
		if (this.stopped) this.bad("steered after the stop");
		if (this.work.quiet) this.bad("steered beside Wi-Fi work");
		if (this.co.runner.openOn.length > 0) this.bad("two operations");
		for (const c of this.nm.clients.values())
			if (ATTEMPT_STATES.has(c.state)) this.bad("steered during an attempt");
		if (this.co.gate.closed() !== null) this.bad("steered while closed");
		if (this.co.restart.closed() !== null) this.bad("steered in the restart");
		for (const x of [d, other]) {
			if (this.reserved.has(x.iface)) this.bad(`${x.iface} is reserved`);
			if (!this.admitted(x.iface)) this.bad(`${x.iface} is not admitted`);
		}
		if (was !== null && !owned(d))
			this.bad(`${d.iface}: changed a foreign lock`);
		if (here === null || there === null)
			this.bad("moved beside an unsettled one");
		// The rescue level moves a stalled radio on its own.
		if (
			move &&
			this.co.policy.mode !== "rescue" &&
			(settingBssid(other.applied ?? []) !== there || !owned(other))
		)
			this.bad("moved beside a partner that is not locked");
		if (this.nm.now - this.lastSentAt < 2_000) this.bad("two within 2 s");
		if (this.stream.state !== "idle") {
			if (this.nm.now - this.sampledAt > 400) this.bad("steered blind");
			const others = this.links.filter((l) => l.iface !== d.iface);
			const anything = this.links.some((l) => this.carries(l));
			if (anything && !others.some((l) => this.carries(l)))
				this.bad("moved the only link that delivers");
		}
	}

	private admitted(iface: string): boolean {
		const r = this.view.radios.get(iface);
		return r !== null && r?.reserved !== true && r?.hotspotMode !== true;
	}

	/** After each test. */
	verify(): void {
		expect(this.nm.violations).toEqual([]);
		expect(this.wrong).toEqual([]);
		this.before?.verify();
	}

	// ── The sender ──────────────────────────────────────────────────────────

	startStream(): void {
		this.stream = { state: "streaming", epoch: this.stream.epoch + 1 };
		this.sampling = true;
		this.takeSample();
	}

	stopStream(): void {
		this.stream = { state: "idle", epoch: this.stream.epoch };
		this.sample = null;
		this.co.senderReply(null);
	}

	private carries(l: Link): boolean {
		if (this.dead.has(l.iface)) return false;
		if (!l.iface.startsWith("wlan")) return true;
		const at = this.nm.position(this.nm.wifi(l.iface));
		return at !== null && !this.dead.has(at);
	}

	private carry(ms: number): void {
		if (this.stream.state === "idle") return;
		for (const l of this.links) {
			const n = (l.rate * ms) / 1000;
			l.sent += n;
			if (!this.carries(l)) continue;
			l.acked = l.sent;
			l.ackedAt = this.nm.now;
		}
	}

	private takeSample(): void {
		if (this.stream.state === "idle" || !this.sampling) return;
		this.sampledAt = this.nm.now;
		this.sample = {
			mode: "enhanced",
			delivery_report: 1,
			sender_session_id: `session-${this.stream.epoch}`,
			snapshot_mono_ms: this.nm.now,
			snapshot_clock: "monotonic",
			links: this.links.map((l) => ({
				ip: l.ip,
				iface: l.iface,
				connected: true,
				timed_out: false,
				incarnation: l.incarnation,
				originals_sent_total: Math.floor(l.sent),
				originals_acked_total: Math.floor(l.acked),
				originals_settled_total: Math.floor(l.acked),
				last_original_ack_age_ms: this.nm.now - l.ackedAt + 20,
				...(this.fields
					? {
							payload_gate: "open",
							payload_gate_reason: "",
							payload_gate_age_ms: 600_000,
						}
					: {}),
			})),
		} as unknown as SenderStats;
	}

	private reply(): void {
		if (this.sample !== null) this.co.senderReply(this.sample);
	}

	// ── Time ────────────────────────────────────────────────────────────────

	private seeAir(): void {
		const asked = this.nm.scans.slice(this.scansSeen);
		this.scansSeen = this.nm.scans.length;
		for (const d of [this.r0, this.r1]) {
			// NetworkManager takes a request during a scan too; the client does not.
			if (!asked.some((s) => s.device === d.path) || this.scanning.has(d))
				continue;
			this.scanning.add(d);
			// Heard early in it; NetworkManager learns of it at its end.
			const heard = this.nm.now + Math.min(this.scanMs, SCAN_MS);
			this.at(this.scanMs, () => {
				this.scanning.delete(d);
				if (this.scanHears) this.sight(d, heard);
				d.lastScan = BigInt(this.nm.now);
			});
		}
		if (!this.scanToSee) for (const d of [this.r0, this.r1]) this.sight(d);
	}

	private sight(d: ModelDevice, at = this.nm.now): void {
		for (const a of d.aps) {
			const strength = this.air.get(a.bssid);
			if (strength === null || strength === undefined) continue;
			a.strength = strength;
			a.lastSeen = Math.floor(at / 1000);
		}
	}

	at(ms: number, run: () => void): void {
		this.agenda.push({ at: this.nm.now + ms, run });
	}

	async flush(): Promise<void> {
		for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
	}

	steerView(): SteerView {
		const radios: AdmittedRadio[] = [];
		for (const iface of ["wlan0", "wlan1"]) {
			const r = this.view.radios.get(iface);
			if (r === null) continue;
			radios.push({
				ifname: iface,
				permanentMac: (ID[iface]?.permMac ?? "").toLowerCase(),
				reserved: this.reserved.has(iface),
				hotspotMode: false,
				signalDbm: -55,
				slopeDbPerS: 0,
				...r,
			});
		}
		return {
			radios,
			skipped: this.view.skipped,
			publishing: this.view.publishing,
		};
	}

	/** Let `ms` pass. */
	async run(ms: number, round: () => Promise<void> = () => this.round()) {
		const end = this.nm.now + ms;
		let last = this.nm.now;
		while (this.nm.now < end) {
			this.nm.now += TICK_MS;
			const { now } = this.nm;
			this.carry(now - last);
			if (Math.floor(last / 1000) !== Math.floor(now / 1000)) {
				this.takeSample();
				this.seeAir();
			}
			last = now;
			const due = this.agenda.filter((e) => e.at <= now);
			this.agenda = this.agenda.filter((e) => e.at > now);
			for (const e of due) e.run();
			if (this.nm.pendingRoams.length === 0) this.roamsAt = null;
			else this.roamsAt ??= now + ROAM_MS;
			if (this.roamsAt !== null && now >= this.roamsAt) this.nm.runRoams();
			const ready = this.waiters.filter((w) => w.at <= now);
			this.waiters = this.waiters.filter((w) => w.at > now);
			for (const w of ready) w.run();
			await this.flush();
			const wait = this.co.runner.dueMs();
			if (wait !== null && now - this.stepped >= wait) {
				this.stepped = now;
				await this.co.runner.step();
			}
			if (now >= this.roundDue || this.againDue) {
				if (now >= this.roundDue) this.roundDue = now + 1_000;
				this.againDue = false;
				if (!this.stopped) await round();
			}
			await this.flush();
		}
	}

	async round(): Promise<void> {
		if (this.stream.state !== "idle") this.reply();
		await this.co.round(this.steerView());
	}

	async stop(budgetMs = 1_700): Promise<void> {
		this.stopped = true;
		const p = this.co.stop("stop", budgetMs);
		await this.run(budgetMs + 100);
		await p;
	}

	// ── What it shows ───────────────────────────────────────────────────────

	dev(iface: Iface): ModelDevice {
		return iface === "wlan0" ? this.r0 : this.r1;
	}
	lock(iface: Iface): string | null {
		const { applied } = this.dev(iface);
		return applied === null ? null : settingBssid(applied);
	}
	/** Where each radio is, and where it is locked. */
	get places(): (string | null)[][] {
		return (["wlan0", "wlan1"] as const).map((i) => [
			this.nm.position(this.dev(i)),
			this.lock(i),
		]);
	}
	/** Requests that set another BSSID, in order. */
	get sent(): string[] {
		return this.lines.flatMap((l) =>
			l.event === "steer-sent" ? [`${l.rule} ${l.op}`] : [],
		);
	}
	events(event: string): SteerLine[] {
		return this.lines.filter((l) => l.event === event);
	}
	get status() {
		return this.co.status();
	}

	/** Split and both locked, nothing streaming. */
	static async split(hooks: Hooks = {}): Promise<Box> {
		const b = new Box(O, O, null, hooks);
		await b.run(8_000);
		b.lines.length = 0;
		return b;
	}
}

export { O, X, Y };
