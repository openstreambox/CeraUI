/**
 * The roaming runner on the NetworkManager model: two radios, a box, and the
 * time that passes between reads.
 */

import { expect } from "bun:test";
import {
	type DecidedOn,
	decidedOn,
	parseStationDump,
	type Sample,
} from "../../modules/network/wifi-roaming/actuator-rules.ts";
import {
	createNmActuator,
	type OwnedStore,
	type RadioIdentity,
} from "../../modules/network/wifi-roaming/nm-actuator.ts";
import type { ApSighting } from "../../modules/network/wifi-roaming/steer-candidates.ts";
import {
	type GateWhy,
	SteerGate,
} from "../../modules/network/wifi-roaming/steer-gate.ts";
import type { MarkPort } from "../../modules/network/wifi-roaming/steer-mark-first.ts";
import {
	type SteerIntent,
	type SteerMode,
	SteerPolicy,
	type SteerRule,
} from "../../modules/network/wifi-roaming/steer-policy.ts";
import type {
	PlannedBaseline,
	ReceiptResult,
} from "../../modules/network/wifi-roaming/steer-receipt.ts";
import type { SteerRestart } from "../../modules/network/wifi-roaming/steer-restart.ts";
import {
	type LookLine,
	type RunnerEvent,
	type RunnerRadio,
	SteerRunner,
} from "../../modules/network/wifi-roaming/steer-runner.ts";
import type {
	FenceBasis,
	SendRefusal,
	StreamView,
} from "../../modules/network/wifi-roaming/steer-sender.ts";
import { type ModelDevice, NmV1Model, settingBssid } from "./nm-v1-model.ts";

export const O = "AA:00:00:00:00:01";
export const X = "AA:00:00:00:00:02";
export const Y = "AA:00:00:00:00:03";
const SSID = new TextEncoder().encode("net");

export const ID: Record<string, RadioIdentity> = {
	wlan0: { ifname: "wlan0", ifindex: 3, permMac: "02:11:22:33:44:55" },
	wlan1: { ifname: "wlan1", ifindex: 4, permMac: "02:11:22:33:44:66" },
};

export const baseline = (mover: string): PlannedBaseline => ({
	session: "s",
	sampledMs: 0,
	windowMs: 3_000,
	settled: 500,
	mover,
	stayers: ["wlan0", "wlan1", "usb0"].filter((i) => i !== mover),
	membership: new Map(),
});

let models: NmV1Model[] = [];

/** After each test: no call broke the contract with NetworkManager. */
export function checkModels(): void {
	for (const nm of models) expect(nm.violations).toEqual([]);
	models = [];
}

export class Rig {
	readonly nm: NmV1Model;
	readonly counter: ModelDevice;
	readonly r0: ModelDevice;
	readonly r1: ModelDevice;
	readonly policy: SteerPolicy;
	readonly events: RunnerEvent[] = [];
	readonly looks: LookLine[] = [];
	onLook: (l: LookLine) => void = () => undefined;
	readonly store: OwnedStore;
	ownedText: string | null = null;
	failOwned = false;
	stream: StreamView = { state: "idle", epoch: 1 };
	receipt: ReceiptResult = { ok: true, baseline: baseline("wlan0") };
	markReceipt: ReceiptResult = { ok: true, baseline: baseline("wlan0") };
	fence: (b: FenceBasis) => SendRefusal | null = () => null;
	fences: FenceBasis[] = [];
	refreshes = 0;
	/** Whether the sender had a new sample when it was asked. */
	sampleNew = true;
	onRefresh: () => void = () => undefined;
	readonly gate = new SteerGate();
	restart: Pick<SteerRestart, "closed" | "ended"> | null = null;
	closed: GateWhy | null = null;
	mismatched = new Set<string>();
	work = { quiet: false, generation: 0 };
	reserved: () => Promise<boolean> = async () => false;
	stallCurrent: (radio: string) => boolean = () => true;
	path: "in-bond" | "mark-first" | "auto" = "auto";
	changes = 0;
	marks = new FakeMarks();
	aps: Map<string, number> = new Map([
		[O, 0],
		[X, 0],
		[Y, 0],
	]);
	readonly runner: SteerRunner;
	readonly act;
	changesBefore = 0;
	private waiters: { at: number; run: () => void }[] = [];
	/** Off: somebody else reads the open operations. */
	stepping = true;
	private agenda: { at: number; run: () => void }[] = [];

	/** `before`: the backend that ran on this box until now. */
	constructor(
		at0 = O,
		at1 = X,
		before: Rig | null = null,
		mode: SteerMode = "steer",
	) {
		this.policy = new SteerPolicy({ mode });
		this.nm = before?.nm ?? new NmV1Model();
		models.push(this.nm);
		this.counter = before?.counter ?? this.nm.addCounter();
		this.ownedText = before?.ownedText ?? null;
		const aps = [O, X, Y];
		this.r0 =
			before?.r0 ??
			this.nm.addWifi({
				iface: "wlan0",
				permMac: ID.wlan0?.permMac ?? "",
				ifindex: 3,
				aps,
				at: at0,
			});
		this.r1 =
			before?.r1 ??
			this.nm.addWifi({
				iface: "wlan1",
				permMac: ID.wlan1?.permMac ?? "",
				ifindex: 4,
				aps,
				at: at1,
			});
		this.store = {
			read: async () => this.ownedText,
			write: async (t) => {
				if (this.failOwned) throw new Error("disk");
				this.ownedText = t;
			},
		};
		let n = 0;
		const rig = this;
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
			owned: this.store,
			nonce: () => {
				n += 1;
				return (before === null ? n : n + 0x1000)
					.toString(16)
					.padStart(32, "0");
			},
		});
		this.runner = new SteerRunner({
			actuator: this.act,
			policy: this.policy,
			sender: {
				get stream() {
					return rig.stream;
				},
				receipt: (want) =>
					want.path === "in-bond" ? this.receipt : this.markReceipt,
				refresh: async () => {
					this.refreshes += 1;
					this.onRefresh();
					return this.sampleNew;
				},
				fence: (b) => {
					this.fences.push(b);
					if (b.kind === "idle" && this.stream.state !== "idle")
						return "stream-started";
					return this.fence(b);
				},
			},
			marks: this.marks,
			movePath: () => this.path,
			now: () => this.nm.now,
			boottimeMs: () => this.nm.now,
			monotonicMs: () => this.nm.now,
			wait: (ms) => this.sleep(ms),
			gate: {
				closed: () =>
					this.closed === null
						? (this.restart?.closed() ?? this.gate.closed())
						: { radio: "wlan1", why: this.closed },
				marked: (id) => this.mismatched.has(id) || this.gate.marked(id),
				ended: (e) => {
					this.gate.ended(e);
					this.restart?.ended(e);
				},
			},
			wifiWork: () => this.work,
			reserved: () => this.reserved(),
			stallCurrent: (radio) => this.stallCurrent(radio),
			sightings: async () => this.sightings(),
			journal: (e) => void this.events.push(e),
			looked: (l) => {
				this.looks.push(l);
				this.onLook(l);
			},
			changed: () => {
				this.changes += 1;
			},
		});
		this.round();
	}

	sightings(): ApSighting[] {
		return [...this.aps].map(([bssid, age]) => ({
			bssid,
			ssid: SSID,
			strength: 80,
			frequency: 5180,
			lastSeenS: (this.nm.now - age) / 1000,
			security: { wpaFlags: 0, rsnFlags: 0, privacy: false },
		}));
	}

	runnerOps(): Map<string, unknown> {
		return (this.runner as unknown as { ops: Map<string, unknown> }).ops;
	}

	admitClear(radio: string): void {
		(this.runner as unknown as { admitClear: (id: string) => void }).admitClear(
			radio,
		);
	}

	row(iface: "wlan0" | "wlan1"): RunnerRadio {
		return {
			id: iface,
			identity: ID[iface] as RadioIdentity,
			conn: this.dev(iface).active ?? "",
			ssid: "net",
		};
	}

	dev(iface: string): ModelDevice {
		return iface === "wlan0" ? this.r0 : this.r1;
	}

	round(): void {
		this.runner.setRadios([this.row("wlan0"), this.row("wlan1")]);
	}

	intent(
		rule: SteerRule,
		op: SteerIntent["op"],
		iface: "wlan0" | "wlan1",
		target: string | null,
		more: Partial<SteerIntent> = {},
	): SteerIntent {
		const other = iface === "wlan0" ? "wlan1" : "wlan0";
		return {
			rule,
			op,
			radio: iface,
			iface,
			conn: this.dev(iface).active ?? "",
			net: "net",
			origin: this.nm.position(this.dev(iface)),
			on: this.on(iface),
			target,
			mover: iface,
			partner: other,
			dead: null,
			outage: null,
			...more,
		};
	}

	/** What a round that reads the radio now decides on. */
	on(iface: "wlan0" | "wlan1"): DecidedOn {
		const d = this.dev(iface);
		const { state } = this.nm.clientOf(d);
		const read = parseStationDump(
			(this.nm.kernel.get(iface) ?? [])
				.map(
					(e) =>
						`Station ${e.mac} (on ${iface})\n\tassociated at [boottime]:\t${Math.floor(e.assocAt / 1000)}.${String(e.assocAt % 1000).padStart(3, "0")}s`,
				)
				.join("\n"),
		);
		return decidedOn({
			a2: { activeConnection: d.active ?? "", v: d.v },
			state,
			k2: read ?? [],
		});
	}

	async flush(): Promise<void> {
		for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
	}

	sleep(ms: number): Promise<void> {
		return new Promise((run) =>
			this.waiters.push({ at: this.nm.now + ms, run: () => run() }),
		);
	}

	at(ms: number, run: () => void): void {
		this.agenda.push({ at: this.nm.now + ms, run });
	}

	/** Let `ms` pass, reading open operations when they are due. */
	async run(ms: number): Promise<void> {
		const end = this.nm.now + ms;
		await this.flush();
		for (;;) {
			const due = this.runner.dueMs();
			const next = Math.min(
				end,
				...this.waiters.map((w) => w.at),
				...this.agenda.map((w) => w.at),
				due === null ? end : this.nm.now + due,
			);
			this.nm.now = Math.max(this.nm.now, next);
			const now = this.nm.now;
			const events = this.agenda.filter((e) => e.at <= now);
			this.agenda = this.agenda.filter((e) => e.at > now);
			for (const e of events) e.run();
			const ready = this.waiters.filter((w) => w.at <= now);
			this.waiters = this.waiters.filter((w) => w.at > now);
			for (const w of ready) w.run();
			await this.flush();
			if (due !== null && this.stepping) await this.runner.step();
			await this.flush();
			if (this.nm.now >= end) return;
		}
	}

	/** One offer, carried as far as it goes by itself. */
	async offer(i: SteerIntent | null): Promise<void> {
		this.runner.offer(i);
		await this.flush();
	}

	/** A proven lock where the radio is. */
	async locked(
		iface: "wlan0" | "wlan1",
		rule: SteerRule = "hold",
	): Promise<void> {
		await this.offer(
			this.intent(rule, "lock", iface, this.nm.position(this.dev(iface))),
		);
		await this.run(600);
		expect(this.lock(iface)).toBe(this.nm.position(this.dev(iface)));
		expect(this.runner.openOn).toEqual([]);
		this.nm.now += 25_000;
		this.events.length = 0;
		this.changesBefore = this.changes;
		this.fences.length = 0;
		this.refreshes = 0;
	}

	lock(iface: string): string | null {
		const { applied } = this.dev(iface);
		return applied === null ? null : settingBssid(applied);
	}

	owned(iface: "wlan0" | "wlan1"): boolean {
		const d = this.dev(iface);
		return (
			JSON.parse(this.ownedText ?? "{}").devices?.[d.path]?.versionId ===
			d.v.toString()
		);
	}

	/** BSSID reapplies on a radio, with their outcome. */
	writes(iface: string): (string | null)[] {
		return this.nm.reapplies
			.filter((r) => r.device === this.dev(iface).path && r.outcome === "ok")
			.map((r) => settingBssid(r.settings));
	}

	async sample(iface: "wlan0" | "wlan1") {
		const b = await this.act.bind(ID[iface] as RadioIdentity);
		if (!b.ok) throw new Error(b.reason);
		const s = await this.act.sample(b.value);
		if (!s.ok) throw new Error(s.reason);
		return { station: b.value, sample: s.value as Sample };
	}

	/** What a round does with a radio: hand its read to the runner. */
	async look(iface: "wlan0" | "wlan1"): Promise<void> {
		const { station, sample } = await this.sample(iface);
		this.runner.lost(this.row(iface), station, sample);
		await this.flush();
	}

	last<T extends RunnerEvent["event"]>(event: T) {
		return this.events.filter((e) => e.event === event).at(-1) as
			| Extract<RunnerEvent, { event: T }>
			| undefined;
	}

	ended() {
		return this.events.flatMap((e) => (e.event === "ended" ? [e.ending] : []));
	}

	why() {
		return this.events.flatMap((e) => (e.event === "not-sent" ? [e.why] : []));
	}
}

export class FakeMarks implements MarkPort {
	readonly log: string[] = [];
	renewals = 0;
	current: ReturnType<MarkPort["state"]>;
	hold = false;
	refuse: "no-session" | null = null;
	onSet: (() => void) | null = null;
	set(iface: string) {
		if (this.refuse !== null)
			return { ok: false as const, reason: this.refuse };
		this.log.push(`set ${iface}`);
		this.current = { state: "marked", phase: "pending", withdrawal: "not-out" };
		this.onSet?.();
		return { ok: true as const };
	}
	withdraw() {
		this.current = {
			state: "marked",
			phase: "pending",
			withdrawal: "withdrawn",
		};
	}
	renew() {
		this.renewals += 1;
		if (this.log.at(-1) !== "renew") this.log.push("renew");
	}
	release(iface: string) {
		this.log.push(`release ${iface}`);
		this.current = undefined;
	}
	cancel(iface: string) {
		this.log.push(`cancel ${iface}`);
		this.current = { state: "ended", reason: "cancelled" };
	}
	state() {
		return this.current;
	}
	holding() {
		return this.hold;
	}
}

/** wlan0 moves from O to X, its partner locked on Y. */
export async function readyToMove(): Promise<Rig> {
	const r = new Rig(O, Y);
	await r.locked("wlan1");
	r.round();
	return r;
}
export const moveOf = (r: Rig, rule: SteerRule = "let-go") =>
	r.intent(rule, "move", "wlan0", X);
