import { afterEach, describe, expect, test } from "bun:test";
import {
	type ModelDevice,
	NmV1Model,
	settingBssid,
	userData,
	withBssid,
	withUserData,
} from "../../../tests/helpers/nm-v1-model.ts";
import { FENCE_KEY, type Sample } from "./actuator-rules.ts";
import {
	createNmActuator,
	type OwnedStore,
	type RadioIdentity,
} from "./nm-actuator.ts";
import type { ApSighting } from "./steer-candidates.ts";
import { type GateWhy, SteerGate } from "./steer-gate.ts";
import type { MarkPort } from "./steer-mark-first.ts";
import {
	type SteerIntent,
	SteerPolicy,
	type SteerRule,
} from "./steer-policy.ts";
import type { PlannedBaseline, ReceiptResult } from "./steer-receipt.ts";
import {
	type RunnerEvent,
	type RunnerRadio,
	SteerRunner,
} from "./steer-runner.ts";
import type { FenceBasis, SendRefusal, StreamView } from "./steer-sender.ts";

const O = "AA:00:00:00:00:01";
const X = "AA:00:00:00:00:02";
const Y = "AA:00:00:00:00:03";
const SSID = new TextEncoder().encode("net");

const ID: Record<string, RadioIdentity> = {
	wlan0: { ifname: "wlan0", ifindex: 3, permMac: "02:11:22:33:44:55" },
	wlan1: { ifname: "wlan1", ifindex: 4, permMac: "02:11:22:33:44:66" },
};

const baseline = (mover: string): PlannedBaseline => ({
	session: "s",
	sampledMs: 0,
	windowMs: 3_000,
	settled: 500,
	mover,
	stayers: ["wlan0", "wlan1", "usb0"].filter((i) => i !== mover),
	membership: new Map(),
});

let models: NmV1Model[] = [];
afterEach(() => {
	for (const nm of models) expect(nm.violations).toEqual([]);
	models = [];
});

class Rig {
	readonly nm = new NmV1Model();
	readonly counter = this.nm.addCounter();
	readonly r0: ModelDevice;
	readonly r1: ModelDevice;
	readonly policy = new SteerPolicy();
	readonly events: RunnerEvent[] = [];
	readonly store: OwnedStore;
	ownedText: string | null = null;
	failOwned = false;
	stream: StreamView = { state: "idle", epoch: 1 };
	receipt: ReceiptResult = { ok: true, baseline: baseline("wlan0") };
	markReceipt: ReceiptResult = { ok: true, baseline: baseline("wlan0") };
	fence: (b: FenceBasis) => SendRefusal | null = () => null;
	fences: FenceBasis[] = [];
	refreshes = 0;
	readonly gate = new SteerGate();
	closed: GateWhy | null = null;
	mismatched = new Set<string>();
	work = { quiet: false, generation: 0 };
	reserved: () => Promise<boolean> = async () => false;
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
	private agenda: { at: number; run: () => void }[] = [];

	constructor(at0 = O, at1 = X) {
		models.push(this.nm);
		const aps = [O, X, Y];
		this.r0 = this.nm.addWifi({
			iface: "wlan0",
			permMac: ID.wlan0?.permMac ?? "",
			ifindex: 3,
			aps,
			at: at0,
		});
		this.r1 = this.nm.addWifi({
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
			instance: "c0ffee01",
			run: this.nm.iw,
			boottimeMs: () => this.nm.now,
			readIfindex: (i) => this.nm.sysfsIfindex(i),
			readProcessStart: (pid) => this.nm.processStarts.get(pid) ?? null,
			readBootId: () => this.nm.bootId,
			readProcessExe: (pid) => this.nm.exe(pid),
			readInstalledVersion: async () => this.nm.packageVersion,
			owned: this.store,
			nonce: () => {
				n += 1;
				return n.toString(16).padStart(32, "0");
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
			wait: (ms) =>
				new Promise((run) =>
					this.waiters.push({ at: this.nm.now + ms, run: () => run() }),
				),
			gate: {
				closed: () =>
					this.closed === null
						? this.gate.closed()
						: { radio: "wlan1", why: this.closed },
				marked: (id) => this.mismatched.has(id) || this.gate.marked(id),
				ended: (e) => this.gate.ended(e),
			},
			wifiWork: () => this.work,
			reserved: () => this.reserved(),
			sightings: async () => this.sightings(),
			journal: (e) => void this.events.push(e),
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
			target,
			mover: iface,
			partner: other,
			dead: null,
			outage: null,
			...more,
		};
	}

	async flush(): Promise<void> {
		for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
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
			if (due !== null) await this.runner.step();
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

class FakeMarks implements MarkPort {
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
async function readyToMove(): Promise<Rig> {
	const r = new Rig(O, Y);
	await r.locked("wlan1");
	r.round();
	return r;
}
const moveOf = (r: Rig, rule: SteerRule = "let-go") =>
	r.intent(rule, "move", "wlan0", X);

describe("a lock", () => {
	test("goes out on the BSS the radio is on, is proven, recorded and ends settled", async () => {
		const r = new Rig();
		r.policy.moved = () => {
			throw new Error("a lock is no move");
		};
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([O]);
		expect(r.owned("wlan0")).toBe(true);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.runner.openOn).toEqual([]);
	});

	test("on a radio that roamed since the decision is not sent", async () => {
		const r = new Rig();
		const i = r.intent("hold", "lock", "wlan0", O);
		r.nm.selfRoam(r.r0, Y);
		await r.offer(i);
		expect(r.writes("wlan0")).toEqual([]);
		expect(r.why()).toEqual(["origin-moved"]);
	});

	test("with a free partner is sent, with an unsettled one is not", async () => {
		const r = new Rig();
		r.nm.linkLoss(r.r1);
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		expect(r.why()).toEqual(["partner-not-settled"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("that could not be recorded is not acted on before it is", async () => {
		const r = new Rig();
		r.failOwned = true;
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(2_000);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		expect(r.ended()).toEqual([]);
		r.failOwned = false;
		await r.run(600);
		expect(r.owned("wlan0")).toBe(true);
		expect(r.ended()).toEqual(["settled"]);
	});

	test("the client refuses gets one clear and stays off", async () => {
		const r = new Rig();
		r.nm.clientOf(r.r0).rejectSet = true;
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		r.at(400, () => {
			r.nm.clientOf(r.r0).rejectSet = false;
		});
		await r.run(3_000);
		expect(r.writes("wlan0")).toEqual([O, null]);
		expect(r.last("undo")?.cause).toBe("rejected");
		expect(r.ended()).toEqual(["cleared"]);
	});

	test("that moved the radio off it before the commit is cleared, never locked elsewhere", async () => {
		const r = new Rig();
		r.reserved = async () => {
			// Between the admission read and the send.
			r.nm.selfRoam(r.r0, Y);
			return false;
		};
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([O, null]);
		expect(r.last("undo")?.cause).toBe("off-target");
		expect(r.ended()).toEqual(["cleared"]);
	});
});

describe("a move", () => {
	test("from a free radio, and from one of our locks, ends settled on the target", async () => {
		for (const own of [false, true]) {
			const r = await readyToMove();
			if (own) {
				await r.locked("wlan0");
				r.round();
			}
			await r.offer(moveOf(r));
			r.at(300, () => r.nm.runRoams());
			await r.run(1_500);
			expect(r.writes("wlan0").at(-1)).toBe(X);
			expect(r.nm.position(r.r0)).toBe(X);
			expect(r.owned("wlan0")).toBe(true);
			expect(r.last("ended")).toMatchObject({ ending: "settled", at: X });
		}
	});

	test("needs its partner settled on a lock of ours", async () => {
		const free = new Rig(O, Y);
		await free.offer(moveOf(free));
		expect(free.why()).toEqual(["partner-not-locked"]);
		const pinned = new Rig(O, Y);
		pinned.nm.operatorReapply(pinned.r1, (s) => withBssid(s, Y));
		await pinned.offer(moveOf(pinned));
		expect(pinned.why()).toEqual(["partner-not-locked"]);
		for (const r of [free, pinned]) expect(r.writes("wlan0")).toEqual([]);
	});

	test("of a radio somebody else locked is not sent", async () => {
		const r = await readyToMove();
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, O));
		const before = r.writes("wlan0").length;
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["not-owned"]);
		expect(r.writes("wlan0").length).toBe(before);
	});

	test("is not sent while any radio of the box is in an attempt", async () => {
		const r = await readyToMove();
		const third = r.nm.addWifi({
			iface: "wlan2",
			permMac: "02:11:22:33:44:77",
			ifindex: 5,
			aps: [O],
			at: O,
		});
		r.nm.startAttempt(third, O);
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["attempt"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("that has not started is undone 1 s after its commit, and nothing roams back", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(990);
		expect(r.writes("wlan0")).toEqual([X]);
		await r.run(20);
		expect(r.last("undo")?.cause).toBe("not-started");
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.policy.holds.active()).toEqual([]);
		r.nm.runRoams();
		await r.run(600);
		expect(r.nm.position(r.r0)).toBe(O);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: O });
	});

	test("that landed just before the cancel stays there, free", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(950);
		let done = false;
		// Between the last read and the cancel: while the cancel's tick runs.
		r.nm.afterEach = (call) => {
			if (!done && call.member === "Reapply" && call.path === r.counter.path) {
				done = true;
				r.nm.runRoams();
			}
		};
		await r.run(1_200);
		expect(done).toBe(true);
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: X });
	});

	test("that started just before runs to its end, with no clear", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(900, () => r.nm.startAttempt(r.r0, X));
		r.at(30_000, () => r.nm.finishAttempt(r.r0));
		await r.run(29_000);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		await r.run(2_000);
		expect(r.writes("wlan0")).toEqual([X]);
		expect(r.ended()).toEqual(["settled"]);
	});

	test("a key renewal on the old AP is not a start", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(500, () => {
			r.nm.clientOf(r.r0).state = "group_handshake";
		});
		r.at(600, () => {
			r.nm.clientOf(r.r0).state = "completed";
		});
		await r.run(1_800);
		expect(r.last("undo")?.cause).toBe("not-started");
	});

	test("that fails loses its lock at the link-loss read, and its target is held", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(200, () => r.nm.startAttempt(r.r0, X));
		r.at(700, () => r.nm.linkLoss(r.r0));
		await r.run(1_200);
		expect(r.last("undo")?.cause).toBe("link-loss");
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		expect(r.policy.holds.active()).toMatchObject([{ net: "net", bssid: X }]);
		r.nm.selfRoam(r.r0, O);
		await r.run(600);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: O });
	});

	test("whose attempt the kernel refused (old AP still listed) loses its lock too", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(200, () => {
			r.nm.clientOf(r.r0).state = "scanning";
		});
		await r.run(700);
		expect(r.last("undo")?.cause).toBe("link-loss");
	});

	test("that lands on a third AP gets one clear and its target is held", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(200, () => r.nm.selfRoam(r.r0, Y));
		await r.run(2_000);
		expect(r.last("undo")?.cause).toBe("off-target");
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.policy.holds.active()).toMatchObject([{ bssid: X }]);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: Y });
	});

	test("an operator's pin during it ends it at once, and nothing more is written", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(400, () => r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y)));
		await r.run(5_000);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.writes("wlan0")).toEqual([X, Y]);
	});

	test("a write that kept our marker but changed the version is taken over, never recorded", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		// An edit of the BSSID that kept `user.data`, before the first read.
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
		await r.run(600);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("an activation elsewhere inside its tick leaves the lock unproven and untouched", async () => {
		const r = await readyToMove();
		r.nm.afterEach = (call) => {
			if (
				call.member === "GetAppliedConnection" &&
				call.path === r.counter.path &&
				r.nm.reapplies.at(-1)?.device === r.counter.path
			)
				r.nm.failedActivation();
		};
		await r.offer(moveOf(r));
		r.nm.afterEach = null;
		await r.run(5_000);
		expect(r.ended()).toEqual(["ambiguous"]);
		expect(r.writes("wlan0")).toEqual([X]);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("a client write around NetworkManager ends it as a mismatch, with no clear", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(300);
		r.nm.clientDirect(r.r0, null);
		await r.run(3_000);
		expect(r.ended()).toEqual(["lock-mismatch"]);
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("ends with the activation, and with a NetworkManager restart", async () => {
		for (const how of [
			(r: Rig) => r.nm.reactivate(r.r0, Y),
			(r: Rig) => r.nm.restartNm(),
			(r: Rig) => r.nm.restartClientKeepingActivation(r.r0),
		]) {
			const r = await readyToMove();
			await r.offer(moveOf(r));
			r.at(400, () => how(r));
			await r.run(1_500);
			expect(r.ended()).toEqual(["teardown"]);
			expect(r.runner.openOn).toEqual([]);
		}
	});

	test("a bus that drops out does not end it", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(300, () => {
			r.nm.transport.connected = false;
			r.nm.transport.emit("disconnected");
		});
		r.at(500, () => r.nm.runRoams());
		r.at(3_000, () => {
			r.nm.transport.connected = true;
			r.nm.transport.emit("connected");
		});
		await r.run(2_500);
		expect(r.ended()).toEqual([]);
		await r.run(2_000);
		expect(r.ended()).toEqual(["settled"]);
	});

	test("a refusal opens no operation and settles the radio for the next clear", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		// The target left NetworkManager's list.
		r.r0.aps.splice(1, 1);
		await r.offer(moveOf(r));
		await r.run(300);
		expect(r.ended()).toEqual(["not-committed"]);
		await r.offer(r.intent("lifetime", "clear", "wlan0", null));
		await r.run(600);
		expect(r.lock("wlan0")).toBeNull();
	});

	test("waits for its target to be seen again, with one scan, and gives up after 10 s", async () => {
		const r = await readyToMove();
		r.aps.set(X, 5_000);
		await r.offer(moveOf(r));
		await r.run(1_000);
		expect(r.nm.scans.length).toBe(1);
		expect(r.writes("wlan0")).toEqual([]);
		r.aps.set(X, 100);
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([X]);
		const late = await readyToMove();
		late.aps.set(X, 5_000);
		await late.offer(moveOf(late));
		await late.run(10_600);
		expect(late.why()).toEqual(["target-stale"]);
		expect(late.nm.scans.length).toBe(1);
	});

	test("its wait for the target ends at once when it is given up", async () => {
		const wait = async (marked: boolean) => {
			const r = await readyToMove();
			r.aps.set(X, 5_000);
			if (marked) {
				r.stream = { state: "streaming", epoch: 1 };
				r.receipt = { ok: false, reason: "share" };
				r.marks.onSet = () => r.marks.withdraw();
			}
			await r.offer(moveOf(r));
			await r.run(600);
			return r;
		};
		const busy = await wait(false);
		busy.work = { quiet: false, generation: 1 };
		await busy.run(600);
		expect(busy.why()).toEqual(["wifi-busy"]);
		const lost = await wait(true);
		const before = lost.marks.renewals;
		await lost.run(1_000);
		expect(lost.marks.renewals).toBeGreaterThan(before);
		lost.marks.current = { state: "ended", reason: "survivor-lost" };
		await lost.run(600);
		expect(lost.why()).toEqual(["survivor-lost"]);
		// A clear of another pair's lock is no reason to give it up.
		const other = await wait(false);
		other.admitClear("wlan9");
		other.aps.set(X, 0);
		await other.run(600);
		expect(other.writes("wlan0")).toEqual([X]);
	});

	test("a split needs the radios on one AP, and the partner still there", async () => {
		const r = new Rig(O, O);
		await r.locked("wlan1", "split");
		r.round();
		const i = r.intent("split", "move", "wlan0", X);
		r.nm.selfRoam(r.r1, X);
		await r.offer(i);
		expect(r.why()).toEqual(["not-shared"]);
		// Splitting is for a shared AP; a plain lock never makes one.
		const s = new Rig(O, O);
		await s.offer(s.intent("hold", "lock", "wlan0", O));
		expect(s.why()).toEqual(["shared"]);
	});

	test("needs its partner on the AP it is locked to", async () => {
		const r = await readyToMove();
		r.nm.selfRoam(r.r1, O);
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["partner-not-locked"]);
	});

	test("of an activation that is over is not sent, nor beside one", async () => {
		const r = await readyToMove();
		const i = moveOf(r);
		r.nm.reactivate(r.r0, O);
		await r.offer(i);
		expect(r.why()).toEqual(["activation-changed"]);
		const s = new Rig(O, Y);
		const l = s.intent("hold", "lock", "wlan0", O);
		s.nm.reactivate(s.r1, Y);
		await s.offer(l);
		expect(s.why()).toEqual(["activation-changed"]);
	});

	test("counts from its send: the spacing, the box's operations, the landing", async () => {
		const r = await readyToMove();
		const moved: string[] = [];
		const { moved: told } = r.policy;
		r.policy.moved = (id, now) => {
			moved.push(id);
			told.call(r.policy, id, now);
		};
		let busy: boolean | null = null;
		const call = r.nm.enqueue;
		r.nm.enqueue = (m) => {
			if (m.call.member === "Reapply" && m.call.path === r.r0.path)
				queueMicrotask(() => {
					busy = r.runner.busy;
				});
			call.call(r.nm, m);
		};
		await r.offer(moveOf(r));
		expect(busy as boolean | null).toBe(true);
		expect(r.policy.spacing.allows("wlan1", "lock", r.nm.now)).toBe(false);
		expect(moved).toEqual([]);
		r.nm.runRoams();
		await r.run(600);
		expect(moved).toEqual(["wlan0"]);
	});

	test("an operator's write that beats its cancel ends it as taken over", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(990);
		r.nm.afterEach = (c) => {
			if (c.member === "Reapply" && c.path === r.counter.path) {
				r.nm.afterEach = null;
				r.nm.operatorReapply(r.r0, (x) => withBssid(x, Y));
			}
		};
		await r.run(600);
		expect(r.last("undo")?.cause).toBe("not-started");
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.lock("wlan0")).toBe(Y);
	});

	test("a reply that comes after its cancel went out says nothing about the cancel", async () => {
		const r = await readyToMove();
		r.nm.loseReply = (c) => c.member === "Reapply" && c.path === r.r0.path;
		await r.offer(moveOf(r));
		const op = [...r.runnerOps().values()][0] as never as {
			write: unknown;
			reply: unknown;
		};
		const late = Promise.withResolvers<{ kind: "refused" }>();
		const first = { reply: late.promise };
		const { follow } = r.runner as unknown as {
			follow: (o: unknown, w: unknown, now: number) => void;
		};
		follow.call(r.runner, op, first, 0);
		follow.call(r.runner, op, { reply: new Promise(() => {}) }, 0);
		late.resolve({ kind: "refused" });
		await r.flush();
		expect(op.reply).toBeNull();
	});

	test("whose activation ends before its request was handled leaves the radio free to lock", async () => {
		const r = await readyToMove();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		r.nm.holdReapplies = false;
		r.nm.afterEach = null;
		r.nm.reactivate(r.r0, O);
		await r.run(600);
		expect(r.ended()).toEqual(["teardown"]);
		r.round();
		r.nm.now += 25_000;
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(600);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("a read that breaks sends nothing and says so", async () => {
		const r = await readyToMove();
		r.reserved = async () => {
			throw new Error("broken");
		};
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["error Error: broken"]);
		expect(r.runner.preparing).toBeNull();
		// The next round decides; this does not ask for one.
		expect(r.changes).toBe(0 + r.changesBefore);
	});
});

describe("late and lost replies", () => {
	test("the read that shows our marker stands in for a late reply", async () => {
		const r = await readyToMove();
		let lost = false;
		r.nm.loseReply = (c) => {
			lost = c.member === "Reapply" && c.path === r.r0.path;
			return lost;
		};
		await r.offer(moveOf(r));
		r.at(300, () => r.nm.runRoams());
		await r.run(1_200);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.owned("wlan0")).toBe(true);
	});

	test("the cancel runs from that read", async () => {
		const r = await readyToMove();
		r.nm.loseReply = (c) => c.member === "Reapply" && c.path === r.r0.path;
		await r.offer(moveOf(r));
		await r.run(900);
		expect(r.last("undo")).toBeUndefined();
		await r.run(600);
		expect(r.last("undo")?.cause).toBe("not-started");
	});

	test("without reply or commit the fence goes at 25 s, and the request cannot happen after it", async () => {
		const r = await readyToMove();
		r.nm.holdReapplies = true;
		const held = () => r.nm.held.filter((m) => m.call.path === r.r0.path);
		// Let the tick through, hold the station's request.
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		expect(held().length).toBe(1);
		r.nm.holdReapplies = false;
		r.nm.afterEach = null;
		await r.run(24_000);
		expect(r.last("fence")).toBeUndefined();
		await r.run(1_800);
		expect(r.last("fence")).toMatchObject({ count: 1 });
		expect(r.ended()).toEqual(["not-committed"]);
		r.nm.releaseHeld();
		await r.run(500);
		expect(r.lock("wlan0")).toBeNull();
		expect(userData(r.r0.applied ?? []).get(FENCE_KEY)).toHaveLength(32);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("a fence on our own lock keeps it ours, so it can still be cleared", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		r.nm.holdReapplies = false;
		r.nm.afterEach = null;
		await r.run(26_000);
		expect(r.ended()).toEqual(["not-committed"]);
		expect(r.lock("wlan0")).toBe(O);
		expect(r.owned("wlan0")).toBe(true);
		await r.offer(r.intent("lifetime", "clear", "wlan0", null));
		await r.run(600);
		expect(r.lock("wlan0")).toBeNull();
	});

	test("fences repeat every 25 s, each with its own tick and nonce; another write proves nothing", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			// Only the counter's ticks get through.
			const ticks = r.nm.held.filter((m) => m.call.path === r.counter.path);
			if (c.path === r.counter.path && ticks.length > 0) {
				const rest = r.nm.held.filter((m) => m.call.path !== r.counter.path);
				r.nm.held.splice(0, r.nm.held.length, ...ticks, ...rest);
				r.nm.releaseHeld(ticks.length);
			}
		};
		await r.offer(moveOf(r));
		await r.run(52_000);
		expect(r.last("fence")).toMatchObject({ count: 2 });
		expect(r.runner.openOn).toEqual(["wlan0"]);
		const nonces = r.nm.held
			.filter((m) => m.call.path === r.r0.path)
			.map((m) =>
				userData(
					(m.call.args as unknown as [Parameters<typeof userData>[0]])[0],
				).get(FENCE_KEY),
			);
		expect(new Set(nonces).size).toBe(3);
		// An operator keeps the first fence's nonce in a write of their own.
		r.nm.operatorReapply(r.r0, (s) =>
			withUserData(
				withBssid(s, Y),
				new Map([...userData(s), [FENCE_KEY, nonces[1] ?? ""]]),
			),
		);
		await r.run(600);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("a request that commits after the fence was sent is proven against its own tick", async () => {
		const r = await readyToMove();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			const ticks = r.nm.held.filter((m) => m.call.path === r.counter.path);
			if (c.path === r.counter.path && ticks.length > 0) {
				const rest = r.nm.held.filter((m) => m.call.path !== r.counter.path);
				r.nm.held.splice(0, r.nm.held.length, ...ticks, ...rest);
				r.nm.releaseHeld(ticks.length);
			}
		};
		await r.offer(moveOf(r));
		await r.run(26_000);
		expect(r.last("fence")).toMatchObject({ count: 1 });
		// Only the request, then nothing of the fence.
		r.nm.releaseHeld(1);
		r.at(100, () => r.nm.runRoams());
		await r.run(1_000);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.owned("wlan0")).toBe(true);
	});
});

describe("a lost link", () => {
	test("clears our lock at once, also while another radio's operation is open", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		await r.offer(moveOf(r));
		r.nm.startAttempt(r.r0, X);
		await r.run(300);
		r.nm.linkLoss(r.r1);
		await r.look("wlan1");
		expect(r.lock("wlan1")).toBeNull();
		expect([...r.runner.openOn].sort()).toEqual(["wlan0", "wlan1"]);
		r.nm.selfRoam(r.r1, O);
		r.nm.finishAttempt(r.r0);
		await r.run(600);
		expect(r.ended().sort()).toEqual(["cleared", "settled"]);
	});

	test("on somebody else's lock is only watched until the radio is back", async () => {
		const r = new Rig(O, Y);
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, O));
		const before = r.writes("wlan0").length;
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		await r.look("wlan0");
		expect(r.events.filter((e) => e.event === "watching").length).toBe(1);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		await r.run(20_000);
		expect(r.writes("wlan0").length).toBe(before);
		r.nm.selfRoam(r.r0, O);
		await r.run(600);
		expect(r.ended()).toEqual(["rejoined"]);
	});

	test("beside a lock of its partner is watched, and steering waits for both", async () => {
		const r = new Rig(O, Y);
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		r.nm.linkLoss(r.r1);
		await r.look("wlan1");
		await r.run(600);
		expect(r.runner.openOn).toEqual(["wlan1"]);
		await r.offer(r.intent("hold", "lock", "wlan1", Y));
		expect(r.writes("wlan1")).toEqual([]);
	});

	test("opens nothing on a radio whose lock the client does not hold", async () => {
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		r.mismatched.add("wlan0");
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		expect(r.runner.openOn).toEqual([]);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("in the gap before an in-attempt retry clears too; the radio rejoins unlocked", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.nm.clientOf(r.r0).state = "disconnected";
		await r.look("wlan0");
		expect(r.lock("wlan0")).toBeNull();
		r.nm.startAttempt(r.r0, O);
		await r.run(40_000);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		r.nm.finishAttempt(r.r0);
		await r.run(600);
		expect(r.ended()).toEqual(["cleared"]);
	});
});

describe("clears", () => {
	test("are recorded as such: no pair is kept, the box's spacing runs, the policy hears why", async () => {
		const told: unknown[] = [];
		for (const lost of [false, true]) {
			const r = await readyToMove();
			r.policy.cleared = (id, rule) => void told.push([id, rule]);
			if (lost) {
				r.nm.linkLoss(r.r1);
				await r.look("wlan1");
				r.nm.selfRoam(r.r1, Y);
			} else await r.offer(r.intent("sweep", "clear", "wlan1", null));
			expect(r.policy.spacing.allows("wlan0", "lock", r.nm.now)).toBe(false);
			await r.run(600);
			expect(r.lock("wlan1")).toBeNull();
			expect(r.owned("wlan1")).toBe(false);
			expect(r.last("ended")?.from?.bssid ?? null).toBe(lost ? null : Y);
		}
		expect(told).toEqual([
			["wlan1", "sweep"],
			["wlan1", null],
		]);
	});

	test("wait for the radio's own attempt, and go out once", async () => {
		const r = await readyToMove();
		r.nm.startAttempt(r.r1, Y);
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		expect(r.why()).toEqual(["attempt"]);
		r.nm.finishAttempt(r.r1);
		const i = r.intent("sweep", "clear", "wlan1", null);
		r.runner.offer(i);
		await r.offer(i);
		expect(r.why()).toEqual(["attempt"]);
		expect(r.events.filter((e) => e.event === "sent").length).toBe(1);
	});

	test("of an activation that is over, or of a lost link by drift, are not sent", async () => {
		const r = await readyToMove();
		const i = r.intent("sweep", "clear", "wlan1", null);
		r.nm.linkLoss(r.r1);
		await r.offer(r.intent("drift", "clear", "wlan1", null));
		r.nm.reactivate(r.r1, Y);
		await r.offer(i);
		expect(r.why()).toEqual(["no-drift", "activation-changed"]);
	});

	test("do nothing at all while another operation is open", async () => {
		const r = await readyToMove();
		r.runnerOps().set("wlan9", {});
		const ticks = r.nm.reapplies.length;
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		expect(r.why()).toEqual(["operation-open"]);
		expect(r.nm.reapplies.length).toBe(ticks);
	});

	test("give way to an operation that opened while they were prepared", async () => {
		for (const lost of [false, true]) {
			const r = await readyToMove();
			if (lost) r.nm.linkLoss(r.r1);
			r.nm.afterEach = (c) => {
				if (c.member === "Reapply" && c.path === r.counter.path)
					r.runnerOps().set(lost ? "wlan1" : "wlan9", {});
			};
			if (lost) await r.look("wlan1");
			else await r.offer(r.intent("sweep", "clear", "wlan1", null));
			expect(r.lock("wlan1")).toBe(Y);
		}
	});

	test("wait for an open operation and for the pair's attempts", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		await r.offer(moveOf(r));
		await r.offer(r.intent("partner-gone", "clear", "wlan1", null));
		expect(r.why()).toEqual(["operation-open"]);
		r.at(100, () => r.nm.runRoams());
		await r.run(1_000);
		r.nm.startAttempt(r.r0, O);
		await r.offer(r.intent("lifetime", "clear", "wlan1", null));
		expect(r.why().at(-1)).toBe("attempt");
		expect(r.lock("wlan1")).toBe(Y);
		r.nm.finishAttempt(r.r0);
		await r.offer(r.intent("lifetime", "clear", "wlan1", null));
		await r.run(600);
		expect(r.lock("wlan1")).toBeNull();
	});

	test("go only to a lock of ours", async () => {
		const r = await readyToMove();
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, X));
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		expect(r.why()).toEqual(["not-owned"]);
		expect(r.lock("wlan1")).toBe(X);
	});

	test("an operator's write between the read and the clear keeps their lock", async () => {
		const r = await readyToMove();
		r.nm.afterEach = (c) => {
			if (c.member === "Reapply" && c.path === r.counter.path) {
				r.nm.afterEach = null;
				r.nm.operatorReapply(r.r1, (s) => withBssid(s, X));
			}
		};
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		await r.run(600);
		expect(r.lock("wlan1")).toBe(X);
		expect(r.ended()).toEqual(["not-committed"]);
	});

	test("the client refuses is final: nothing more is written", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r1).rejectSet = true;
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		await r.run(5_000);
		expect(r.ended()).toEqual(["set-rejected"]);
		expect(r.writes("wlan1")).toEqual([Y, null]);
	});

	test("a pin right after a clear is a takeover, whatever the client holds", async () => {
		const r = await readyToMove();
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, X));
		await r.run(600);
		expect(r.ended()).toEqual(["taken-over"]);
	});

	test("of drift goes only while the radio is off its lock", async () => {
		const r = await readyToMove();
		await r.offer(r.intent("drift", "clear", "wlan1", null));
		expect(r.why()).toEqual(["no-drift"]);
		r.nm.selfRoam(r.r1, O);
		await r.offer(r.intent("drift", "clear", "wlan1", null));
		await r.run(600);
		expect(r.lock("wlan1")).toBeNull();
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: O });
	});

	test("stop what relies on that lock and is not sent yet", async () => {
		const r = await readyToMove();
		// The partner's link is lost between the move's reads and its send.
		r.reserved = async () => {
			r.nm.linkLoss(r.r1);
			await r.look("wlan1");
			return false;
		};
		await r.offer(moveOf(r));
		await r.run(300);
		expect(r.why()).toEqual(["lock-cleared"]);
		expect(r.writes("wlan0")).toEqual([]);
		expect(r.lock("wlan1")).toBeNull();
	});
});

describe("the last check before the send", () => {
	const cases: [string, (r: Rig) => void, string][] = [
		["stop", (r) => r.runner.stop("stopped"), "stopped"],
		[
			"a user's Wi-Fi command, even one already over",
			(r) => {
				r.work = { quiet: false, generation: 1 };
			},
			"wifi-busy",
		],
		[
			"the quiet time after one",
			(r) => {
				r.work = { quiet: true, generation: 0 };
			},
			"wifi-busy",
		],
		[
			"a closed box",
			(r) => {
				r.closed = "lock-mismatch";
			},
			"lock-mismatch",
		],
		[
			"a stream that started",
			(r) => {
				r.stream = { state: "starting", epoch: 2 };
			},
			"stream-started",
		],
		[
			"a recovery that opened",
			(r) =>
				void (r.runner as unknown as { ops: Map<string, unknown> }).ops.set(
					"wlan9",
					{},
				),
			"operation-open",
		],
		[
			"reads older than 100 ms",
			(r) => {
				r.nm.now += 101;
			},
			"reads-too-old",
		],
		[
			"a clear of any lock let through",
			(r) => r.admitClear("wlan9"),
			"cleared-meanwhile",
		],
		["the 2 s spacing", (r) => r.policy.spacing.sent(r.nm.now), "spacing"],
		[
			"the radio's own spacing",
			(r) => r.policy.spacing.moved("wlan0", r.nm.now - 10_000),
			"spacing",
		],
	];
	for (const [name, change, why] of cases)
		test(`sends nothing after ${name}`, async () => {
			const r = await readyToMove();
			r.reserved = async () => {
				change(r);
				return false;
			};
			await r.offer(moveOf(r));
			expect(r.why()).toEqual([why]);
			expect(r.writes("wlan0")).toEqual([]);
			r.runnerOps().delete("wlan9");
		});

	test("a rescue may come 10 s after a move, a planned move 20 s after", async () => {
		for (const [rule, goes] of [
			["rescue", true],
			["let-go", false],
		] as const) {
			const r = await readyToMove();
			r.stream = { state: "streaming", epoch: 1 };
			r.policy.spacing.moved("wlan0", r.nm.now - 12_000);
			await r.offer(r.intent(rule, "move", "wlan0", X, { dead: {} as never }));
			expect(r.writes("wlan0")).toEqual(goes ? [X] : []);
		}
	});

	test("a hotspot seen by the last look, or a look that failed, sends nothing", async () => {
		const r = await readyToMove();
		r.reserved = async () => true;
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["reserved"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("exactly 100 ms is still fresh", async () => {
		const r = await readyToMove();
		r.reserved = async () => {
			r.nm.now += 100;
			return false;
		};
		await r.offer(moveOf(r));
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("without the counter connection nothing goes out", async () => {
		const r = await readyToMove();
		r.nm.actives.delete(r.counter.active ?? "");
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["no-counter"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("from 18 s of a fading lock's lifetime only a rescue still goes", async () => {
		for (const [rule, goes] of [
			["let-go", false],
			["rescue", true],
		] as const) {
			const r = await readyToMove();
			r.policy.cutOff = () => true;
			if (rule === "rescue") r.stream = { state: "streaming", epoch: 1 };
			await r.offer(r.intent(rule, "move", "wlan0", X, { dead: {} as never }));
			expect(r.writes("wlan0")).toEqual(goes ? [X] : []);
			if (!goes) expect(r.why()).toEqual(["cut-off"]);
		}
		// Once the clear is due it goes first, before a rescue too.
		const r = await readyToMove();
		r.policy.clearDue = () => true;
		r.stream = { state: "streaming", epoch: 1 };
		await r.offer(
			r.intent("rescue", "move", "wlan0", X, { dead: {} as never }),
		);
		expect(r.why()).toEqual(["clear-due"]);
	});
});

describe("what a request stands on", () => {
	const streaming = async () => {
		const r = await readyToMove();
		r.stream = { state: "streaming", epoch: 1 };
		return r;
	};

	test("idle: no receipt, and the stream must not start", async () => {
		const r = await readyToMove();
		r.receipt = { ok: false, reason: "no-report" };
		await r.offer(moveOf(r));
		expect(r.fences).toEqual([{ kind: "idle", epoch: 1 }]);
		expect(r.refreshes).toBe(0);
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("planned, while streaming: a receipt, a fresh sample and the send check", async () => {
		const r = await streaming();
		await r.offer(moveOf(r));
		expect(r.refreshes).toBe(1);
		expect(r.fences).toMatchObject([{ kind: "planned", epoch: 1 }]);
		expect(r.writes("wlan0")).toEqual([X]);
		const no = await streaming();
		no.fence = () => "stayer-stale";
		await no.offer(moveOf(no));
		expect(no.why()).toEqual(["stayer-stale"]);
		expect(no.writes("wlan0")).toEqual([]);
	});

	test("planned: the partner must be one of the links that carry", async () => {
		const r = await streaming();
		r.receipt = {
			ok: true,
			baseline: { ...baseline("wlan0"), stayers: ["usb0"] },
		};
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["partner-not-carrying"]);
	});

	test("a rescue and a probe need no receipt, a setup lock uses their check", async () => {
		const dead = { iface: "wlan0" } as never;
		const outage = { sinceMs: 5 } as never;
		const wants: [Partial<SteerIntent>, string][] = [
			[{ rule: "rescue", dead }, "rescue"],
			[{ rule: "probe", outage }, "probe"],
		];
		for (const [more, kind] of wants) {
			const r = await streaming();
			r.receipt = { ok: false, reason: "settled" };
			await r.offer({ ...moveOf(r), ...more });
			expect(r.fences).toMatchObject([
				kind === "probe" ? { kind, mover: "wlan0" } : { kind },
			]);
			expect(r.writes("wlan0")).toEqual([X]);
			const s = new Rig(O, Y);
			s.stream = { state: "streaming", epoch: 1 };
			s.receipt = { ok: false, reason: "settled" };
			await s.offer({
				...s.intent("rescue", "lock", "wlan0", O, { mover: "wlan1" }),
				...more,
			});
			expect(s.fences).toMatchObject([
				kind === "rescue"
					? { kind: "rescue-setup", partner: "wlan0" }
					: { kind: "probe", mover: "wlan1" },
			]);
			expect(s.writes("wlan0")).toEqual([O]);
		}
	});

	test("a probe whose radio is gone does not lock its partner", async () => {
		const r = new Rig(O, Y);
		r.stream = { state: "streaming", epoch: 1 };
		await r.offer(
			r.intent("probe", "lock", "wlan0", O, {
				mover: "gone",
				outage: { sinceMs: 5 } as never,
			}),
		);
		expect(r.why()).toEqual(["radio-gone"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("no planned move while a link is not confirmed back; a rescue goes", async () => {
		const r = await streaming();
		r.marks.hold = true;
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["readmission-hold"]);
		// Not even a link was taken out for it.
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		expect(r.marks.log).toEqual([]);
		r.receipt = { ok: true, baseline: baseline("wlan0") };
		// A hold that begins after the receipt counts too.
		const late = await streaming();
		late.reserved = async () => {
			late.marks.hold = true;
			return false;
		};
		await late.offer(moveOf(late));
		expect(late.why()).toEqual(["readmission-hold"]);
		await r.offer({ ...moveOf(r, "rescue"), dead: {} as never });
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("no receipt: the link goes out first only when the stream is spread or too thin", async () => {
		for (const [reason, marked] of [
			["settled", true],
			["share", true],
			["first-minute", false],
			["delivery", false],
			["gate", false],
			["membership", false],
			["rate", false],
			["no-stayer", false],
		] as const) {
			const r = await streaming();
			r.receipt = { ok: false, reason };
			r.marks.onSet = () => r.marks.withdraw();
			await r.offer(moveOf(r));
			await r.run(100);
			expect([reason, r.marks.log.includes("set wlan0")]).toEqual([
				reason,
				marked,
			]);
			expect(r.writes("wlan0")).toEqual(marked ? [X] : []);
			if (!marked) expect(r.why()).toEqual([reason]);
		}
	});

	test("the move path setting: in-bond never marks, mark-first always does", async () => {
		const bond = await streaming();
		bond.path = "in-bond";
		bond.receipt = { ok: false, reason: "share" };
		await bond.offer(moveOf(bond));
		expect(bond.why()).toEqual(["share"]);
		expect(bond.marks.log).toEqual([]);
		const first = await streaming();
		first.path = "mark-first";
		first.marks.onSet = () => first.marks.withdraw();
		await first.offer(moveOf(first));
		expect(first.marks.log[0]).toBe("set wlan0");
		const early = await streaming();
		early.path = "mark-first";
		early.receipt = { ok: false, reason: "first-minute" };
		await early.offer(moveOf(early));
		expect(early.why()).toEqual(["first-minute"]);
		expect(early.marks.log).toEqual([]);
	});

	test("mark first: kept through the move, and released when it ended", async () => {
		const r = await streaming();
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		await r.run(1_000);
		expect(r.writes("wlan0")).toEqual([]);
		r.marks.withdraw();
		await r.run(300);
		expect(r.writes("wlan0")).toEqual([X]);
		expect(r.marks.log.some((l) => l.startsWith("release"))).toBe(false);
		r.nm.runRoams();
		await r.run(600);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.marks.log.at(-1)).toBe("release wlan0");
	});

	test("mark first: no withdrawal, no receipt, a lost survivor or a user ends it with the link back", async () => {
		const ends: [(r: Rig) => void, string][] = [
			[
				(r) => {
					r.marks.current = { state: "ended", reason: "no-withdrawal" };
				},
				"no-withdrawal",
			],
			[
				(r) => {
					r.marks.withdraw();
					r.markReceipt = { ok: false, reason: "delivery" };
				},
				"no-receipt delivery",
			],
			[
				(r) => {
					r.marks.current = { state: "ended", reason: "survivor-lost" };
				},
				"survivor-lost",
			],
			[
				(r) => {
					r.work = { quiet: true, generation: 1 };
				},
				"wifi-busy",
			],
			[(r) => r.runner.stop("stopped"), "stopped"],
		];
		for (const [change, why] of ends) {
			const r = await streaming();
			r.receipt = { ok: false, reason: "share" };
			await r.offer(moveOf(r));
			change(r);
			await r.run(10_500);
			expect(r.why()).toEqual([why]);
			expect(r.writes("wlan0")).toEqual([]);
			expect(r.marks.log.some((l) => l === "cancel wlan0")).toBe(true);
			expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		}
	});

	test("mark first: a refusal after the receipt sends nothing and puts the link back", async () => {
		for (const [change, why] of [
			[
				(r: Rig) => {
					r.marks.current = { state: "ended", reason: "survivor-lost" };
				},
				"survivor-lost",
			],
			[
				(r: Rig) => {
					r.marks.current = undefined;
				},
				"mark-gone",
			],
			[
				(r: Rig) => {
					r.closed = "lock-mismatch";
				},
				"lock-mismatch",
			],
		] as const) {
			const r = await streaming();
			r.receipt = { ok: false, reason: "share" };
			r.marks.onSet = () => r.marks.withdraw();
			r.reserved = async () => {
				change(r);
				return false;
			};
			await r.offer(moveOf(r));
			await r.run(300);
			expect(r.why()).toEqual([why]);
			expect(r.writes("wlan0")).toEqual([]);
			expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		}
	});

	test("mark first: giving up puts the link back at once, and it is renewed while the move runs", async () => {
		const r = await streaming();
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		r.runner.cancel("wifi-busy");
		expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		const s = await streaming();
		s.receipt = { ok: false, reason: "share" };
		s.marks.onSet = () => s.marks.withdraw();
		await s.offer(moveOf(s));
		expect(s.writes("wlan0")).toEqual([X]);
		const before = s.marks.renewals;
		s.nm.startAttempt(s.r0, X);
		await s.run(1_000);
		expect(s.marks.renewals).toBe(before + 4);
		s.nm.finishAttempt(s.r0);
		await s.run(300);
	});

	test("a stream that ended takes a rescue with it", async () => {
		const r = await readyToMove();
		await r.offer({ ...moveOf(r, "rescue"), dead: {} as never });
		expect(r.why()).toEqual(["stream-changed"]);
	});
});

describe("decisions made while something is open", () => {
	test("of three only the last is sent, and only if decided again on fresh reads", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		expect(r.writes("wlan0")).toEqual([X]);
		await r.offer(r.intent("let-go", "move", "wlan0", Y));
		await r.offer(r.intent("split", "move", "wlan0", Y));
		const last = r.intent("hold", "lock", "wlan0", X);
		await r.offer(last);
		expect(
			r.events.flatMap((e) =>
				e.event === "superseded" ? [e.intent.rule] : [],
			),
		).toEqual(["let-go", "split"]);
		r.nm.runRoams();
		await r.run(600);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.writes("wlan0")).toEqual([X]);
		// The next round decides something else: the kept one is not sent.
		await r.offer(null);
		expect(r.last("superseded")?.intent.rule).toBe("hold");
		expect(r.writes("wlan0")).toEqual([X]);
		const told = r.events.length;
		await r.offer(null);
		expect(r.events.length).toBe(told);
	});

	test("a kept one decided again goes out as that round's decision", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.nm.runRoams();
		const again = r.intent("let-go", "move", "wlan0", Y, { origin: X });
		await r.offer(again);
		r.at(0, () => r.nm.selfRoam(r.r1, O));
		await r.run(600);
		expect(r.ended()).toEqual(["settled"]);
		await r.offer(again);
		expect(r.last("superseded")).toBeUndefined();
		expect(r.why()).toEqual(["partner-not-locked"]);
	});

	test("stop and a user's command empty them", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.offer(r.intent("let-go", "move", "wlan0", Y));
		r.runner.cancel("wifi-busy");
		r.nm.runRoams();
		await r.run(600);
		await r.offer(null);
		expect(r.last("superseded")).toBeUndefined();
		const s = await readyToMove();
		s.runner.stop("stopped");
		const { changes } = s;
		await s.offer(moveOf(s));
		expect(s.writes("wlan0")).toEqual([]);
		// Nothing is tried, so nothing is refused and decided again.
		expect(s.events).toEqual([]);
		expect(s.changes).toBe(changes);
	});

	test("a rescue does not wait for a planned move that is not sent yet", async () => {
		const r = await readyToMove();
		r.stream = { state: "streaming", epoch: 1 };
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		const rescue = { ...moveOf(r, "rescue"), dead: {} as never };
		await r.offer(rescue);
		await r.run(300);
		expect(r.why()).toEqual(["superseded"]);
		expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		expect(r.changes).toBe(r.changesBefore + 1);
		await r.offer(rescue);
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("the same decision again leaves the preparation alone", async () => {
		const r = await readyToMove();
		r.aps.set(X, 5_000);
		await r.offer(moveOf(r));
		await r.offer(moveOf(r));
		await r.offer(null);
		// Nor does another planned move push it aside.
		await r.offer(r.intent("split", "move", "wlan0", Y));
		expect(r.why()).toEqual([]);
		expect(r.runner.preparing).toMatchObject({ rule: "let-go" });
		r.aps.set(X, 0);
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([X]);
		r.nm.runRoams();
		await r.run(600);
		await r.offer(null);
		expect(
			r.events.flatMap((e) =>
				e.event === "superseded" ? [e.intent.rule] : [],
			),
		).toEqual(["split"]);
	});

	test("every end asks for a new round", async () => {
		const r = await readyToMove();
		const before = r.changes;
		await r.offer(moveOf(r));
		r.nm.runRoams();
		await r.run(600);
		expect(r.changes).toBe(before + 1);
	});
});

describe("the box gate", () => {
	const gateRead = async (r: Rig, iface: "wlan0" | "wlan1") => {
		const { station, sample } = await r.sample(iface);
		const scanning = r.nm.clientOf(r.dev(iface)).scanning;
		r.gate.read(iface, {
			station,
			sample,
			scanning,
			open: r.runner.openOn.includes(iface),
			nowMs: r.nm.now,
		});
	};
	/** An activation elsewhere takes a version between our tick and its read. */
	const strangerInTick = (r: Rig) => {
		r.nm.afterEach = (call) => {
			if (
				call.member === "GetAppliedConnection" &&
				call.path === r.counter.path &&
				r.nm.reapplies.at(-1)?.device === r.counter.path
			)
				r.nm.failedActivation();
		};
	};
	/** The partner's own steering is refused, with this reason. */
	const refused = async (r: Rig) => {
		r.nm.now += 25_000;
		r.round();
		r.events.length = 0;
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, null));
		await r.offer(r.intent("hold", "lock", "wlan1", r.nm.position(r.r1)));
		await r.run(600);
		return r.why();
	};

	test("a move that ended unproven keeps the box shut, until the radio moved", async () => {
		const r = await readyToMove();
		strangerInTick(r);
		await r.offer(moveOf(r));
		r.nm.afterEach = null;
		await r.run(600);
		expect(r.ended()).toEqual(["ambiguous"]);
		await gateRead(r, "wlan0");
		expect(await refused(r)).toEqual(["roam-pending"]);
		r.nm.startAttempt(r.r0, X);
		r.nm.finishAttempt(r.r0);
		await gateRead(r, "wlan0");
		expect(await refused(r)).toEqual([]);
	});

	test("an operator's pin during a move: the client took it, the box is open", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(400, () => r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y)));
		await r.run(2_000);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.gate.why("wlan0")).toBe("roam-pending");
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toBeNull();
	});

	test("one the client refused: shut from the read that ended the move", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(400, () => {
			r.nm.clientOf(r.r0).rejectSet = true;
			r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
		});
		await r.run(2_000);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
	});

	test("the same before the first read of the move, and before its read-back", async () => {
		for (const before of ["read", "read-back"]) {
			const r = await readyToMove();
			const pin = () => {
				r.nm.clientOf(r.r0).rejectSet = true;
				r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
			};
			if (before === "read-back")
				r.nm.afterEach = () => {
					const op = r.runnerOps().get("wlan0") as
						| { phase: string }
						| undefined;
					if (op?.phase !== "confirm") return;
					r.nm.afterEach = null;
					pin();
				};
			await r.offer(moveOf(r));
			if (before === "read") pin();
			await r.run(2_000);
			expect(r.ended()).toEqual(["taken-over"]);
			expect(r.gate.why("wlan0")).toBe("lock-mismatch");
		}
	});

	test("a clear the client refused is marked as that, on the version it left", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r1).rejectSet = true;
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		await r.run(600);
		expect(r.gate.closed()).toEqual({ radio: "wlan1", why: "set-rejected" });
		await gateRead(r, "wlan1");
		expect(r.gate.why("wlan1")).toBe("set-rejected");
		r.nm.clientOf(r.r1).rejectSet = false;
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, Y));
		await r.flush();
		await gateRead(r, "wlan1");
		expect(r.gate.closed()).toBeNull();
	});

	test("a move that ended unproven is looked at once more: the client may have refused it", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r0).rejectSet = true;
		strangerInTick(r);
		await r.offer(moveOf(r));
		r.nm.afterEach = null;
		await r.run(600);
		expect(r.ended()).toEqual(["ambiguous"]);
		expect(r.gate.why("wlan0")).toBe("lock-mismatch");
	});

	test("so is one whose fence could not be proven", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		r.nm.holdReapplies = false;
		strangerInTick(r);
		r.nm.clientDirect(r.r0, null);
		await r.run(26_000);
		r.nm.afterEach = null;
		expect(r.last("fence")).toMatchObject({ count: 1 });
		expect(r.ended()).toEqual(["ambiguous"]);
		expect(r.gate.why("wlan0")).toBe("lock-mismatch");
	});

	test("a client changed behind NetworkManager marks the radio as the move ends", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(300);
		r.nm.clientDirect(r.r0, null);
		await r.run(600);
		expect(r.ended()).toEqual(["lock-mismatch"]);
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
	});

	test("a refused write of another under a lost link is found, and no operation opens after", async () => {
		const r = new Rig(O, Y);
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, O));
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		expect(r.runner.openOn).toEqual(["wlan0"]);
		r.nm.clientOf(r.r0).rejectSet = true;
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, null));
		await r.run(600);
		expect(r.ended()).toEqual(["lock-mismatch"]);
		expect(r.gate.marked("wlan0")).toBe(true);
		await r.look("wlan0");
		expect(r.runner.openOn).toEqual([]);
	});

	test("a client restarted under our lock shuts the box, and nothing is written", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		const before = r.writes("wlan0").length;
		r.nm.restartClientKeepingActivation(r.r0);
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		await r.run(600);
		expect(r.runner.openOn).toEqual([]);
		expect(r.writes("wlan0")).toHaveLength(before);
	});

	test("the partner's lost link is cleared while the box is shut", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.clientDirect(r.r0, null);
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
		r.nm.linkLoss(r.r1);
		await r.look("wlan1");
		expect(r.lock("wlan1")).toBeNull();
		r.nm.selfRoam(r.r1, Y);
		await r.run(600);
		expect(r.ended()).toEqual(["cleared"]);
	});

	test("a lost link on a radio with a roam to come opens its operation", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		const { station } = await r.sample("wlan0");
		r.gate.pending("wlan0", station, { bssid: O, t: 1 }, X);
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		expect(r.lock("wlan0")).toBeNull();
		expect(r.runner.openOn).toEqual(["wlan0"]);
	});

	test("a radio marked between the decision and the send stops it", async () => {
		const r = await readyToMove();
		r.reserved = async () => {
			r.nm.clientDirect(r.r1, null);
			await gateRead(r, "wlan1");
			return false;
		};
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["lock-mismatch"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("our own write on its way to the client marks nothing", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r0).rejectSet = true;
		await r.offer(moveOf(r));
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toBeNull();
	});
});
