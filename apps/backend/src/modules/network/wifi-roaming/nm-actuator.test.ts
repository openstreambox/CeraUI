/*
  The actuator's contract, apart from any daemon design: the request rules,
  the expectation and not-after on every request, one request per radio with
  a latest-wins slot, and the settlement predicate. The backend here is a
  script; nm-bssid-lock-r7.test.ts runs the same actuator against a model of
  the patched daemon.
*/
import { beforeEach, describe, expect, test } from "bun:test";

import {
	type ActuatorRequest,
	type BssidLockBackend,
	createNmActuator,
	FENCE_MARGIN_MS,
	type MatchedOutcome,
	type NmActuator,
	NOT_AFTER_MS,
	type Observation,
	type PendingRequest,
	type RadioState,
	type ReplyOutcome,
	SETTLE_BOUND_MS,
	type WireRequest,
} from "./nm-actuator.ts";

const A = "0A:00:00:00:00:0A";
const B = "0A:00:00:00:00:0B";

interface Deferred {
	resolve(o: ReplyOutcome): void;
}

/** A scripted backend: one connection, numbered sends, a settable daemon. */
class ScriptBackend implements BssidLockBackend<RadioState, Observation> {
	current: string | null = ":1.7";
	seq = 0;
	epoch = 0;
	now = 50_000;
	readonly sent: { state: RadioState; wire: WireRequest; reply: Deferred }[] =
		[];
	readonly matchCalls: PendingRequest[] = [];
	matchResult: MatchedOutcome | "mismatch" | null = null;
	buildable = true;
	daemon() {
		return this.current;
	}
	async read() {
		return { ok: false as const, reason: "no-device" as const };
	}
	async probe() {
		return "patched" as const;
	}
	async accessPoints() {
		return [];
	}
	async requestScan() {
		return "requested" as const;
	}
	submit(state: RadioState, wire: WireRequest) {
		if (!this.buildable) return null;
		let resolve!: (o: ReplyOutcome) => void;
		const reply = new Promise<ReplyOutcome>((r) => {
			resolve = r;
		});
		this.sent.push({ state, wire, reply: { resolve } });
		this.seq += 1;
		return {
			stamp: { seq: this.seq, epoch: this.epoch, sentAtMs: this.now },
			correlation: this.seq,
			reply,
		};
	}
	async observe(r: Pick<RadioState, "daemon" | "device">) {
		return this.look(r, true);
	}
	/** An observation sent now. */
	look(r: Pick<RadioState, "daemon" | "device">, quiet: boolean): Observation {
		this.seq += 1;
		return {
			daemon: r.daemon,
			device: r.device,
			quiet,
			stamp: { seq: this.seq, epoch: this.epoch, sentAtMs: this.now },
		};
	}
	match(_o: Observation, req: PendingRequest) {
		this.matchCalls.push(req);
		return this.matchResult;
	}
	dispose() {}
}

let be: ScriptBackend;
let act: NmActuator<RadioState, Observation>;
let clockReadable: boolean;

const radio = (over: Partial<RadioState> = {}): RadioState => ({
	identity: { ifname: "wlan0", ifindex: 5, permMac: "02:00:00:00:00:01" },
	daemon: ":1.7",
	device: "/dev/4",
	activation: "/ac/1",
	apBssid: A,
	lock: null,
	ownership: "free",
	readAtMs: 0,
	...over,
});

beforeEach(() => {
	be = new ScriptBackend();
	clockReadable = true;
	act = createNmActuator({
		backend: be,
		boottimeMs: () => (clockReadable ? be.now : undefined),
	});
});

function sendOk(state: RadioState, req: ActuatorRequest): PendingRequest {
	const s = act.send(state, req);
	if (!s.ok) throw new Error(s.reason);
	return s.pending;
}

async function reply(i: number, o: ReplyOutcome): Promise<void> {
	be.sent[i]?.reply.resolve(o);
	await Promise.resolve();
	await Promise.resolve();
}

const done: MatchedOutcome = { verdict: "done", detail: { outcome: "locked" } };

describe("the request rules", () => {
	test("a lock targets where the radio is, with the expectation and not-after", () => {
		sendOk(radio(), { kind: "lock" });
		expect(be.sent[0]?.wire).toEqual({
			kind: "lock",
			target: A,
			expect: A,
			notAfterMs: be.now + NOT_AFTER_MS,
		});
	});

	test("a move names its target and expects the origin", () => {
		sendOk(radio(), { kind: "move", target: B.toLowerCase() });
		expect(be.sent[0]?.wire).toEqual({
			kind: "move",
			target: B,
			expect: A,
			notAfterMs: be.now + NOT_AFTER_MS,
		});
	});

	test("a clear carries the expectation and not-after too", () => {
		sendOk(radio({ lock: A, ownership: "own" }), {
			kind: "clear",
			completed: true,
		});
		expect(be.sent[0]?.wire).toEqual({
			kind: "clear",
			target: null,
			expect: A,
			notAfterMs: be.now + NOT_AFTER_MS,
		});
	});

	const refused: [string, RadioState, ActuatorRequest, string][] = [
		[
			"an operator's lock, locked",
			radio({ lock: A, ownership: "operator" }),
			{ kind: "lock" },
			"operator-lock",
		],
		[
			"an operator's lock, moved",
			radio({ lock: A, ownership: "operator" }),
			{ kind: "move", target: B },
			"operator-lock",
		],
		[
			"an operator's lock, cleared",
			radio({ lock: A, ownership: "operator" }),
			{ kind: "clear", completed: true },
			"operator-lock",
		],
		[
			"another instance's lock, locked",
			radio({ lock: B, ownership: "foreign" }),
			{ kind: "lock" },
			"foreign-lock",
		],
		[
			"another instance's lock, moved",
			radio({ lock: A, ownership: "foreign" }),
			{ kind: "move", target: B },
			"foreign-lock",
		],
		[
			"a clear of a free radio",
			radio(),
			{ kind: "clear", completed: true },
			"not-locked",
		],
		[
			"a clear of a radio not COMPLETED",
			radio({ lock: A, ownership: "own" }),
			{ kind: "clear", completed: false },
			"not-completed",
		],
		[
			"a radio on no BSS",
			radio({ apBssid: null, lock: A, ownership: "own" }),
			{ kind: "clear", completed: true },
			"no-access-point",
		],
		[
			"a lock where it is already locked",
			radio({ lock: A, ownership: "own" }),
			{ kind: "lock" },
			"no-change",
		],
		[
			"a move to where it is",
			radio(),
			{ kind: "move", target: A },
			"bad-target",
		],
		[
			"a move to a non-MAC",
			radio(),
			{ kind: "move", target: "nope" },
			"bad-target",
		],
	];
	for (const [name, state, req, reason] of refused)
		test(`refuses ${name} (${reason}) and sends nothing`, () => {
			expect(act.send(state, req)).toEqual({
				ok: false,
				reason: reason as never,
			});
			expect(be.sent).toEqual([]);
		});

	test("another instance's lock may be cleared", () => {
		sendOk(radio({ lock: A, ownership: "foreign" }), {
			kind: "clear",
			completed: true,
		});
		expect(be.sent).toHaveLength(1);
	});

	test("the guard runs after the rules, last; false sends nothing", () => {
		const order: string[] = [];
		expect(
			act.send(
				radio({ ownership: "operator", lock: A }),
				{ kind: "lock" },
				() => {
					order.push("guard");
					return true;
				},
			),
		).toEqual({ ok: false, reason: "operator-lock" });
		expect(order).toEqual([]);
		expect(act.send(radio(), { kind: "lock" }, () => false)).toEqual({
			ok: false,
			reason: "guarded",
		});
		expect(be.sent).toEqual([]);
	});

	test("a read from another daemon, an unreadable clock or an unbuildable request sends nothing", () => {
		expect(act.send(radio({ daemon: ":1.3" }), { kind: "lock" })).toEqual({
			ok: false,
			reason: "daemon-changed",
		});
		clockReadable = false;
		expect(act.send(radio(), { kind: "lock" })).toEqual({
			ok: false,
			reason: "clock-unreadable",
		});
		clockReadable = true;
		be.buildable = false;
		expect(act.send(radio(), { kind: "lock" })).toEqual({
			ok: false,
			reason: "unbuildable",
		});
		expect(act.unsettled(radio())).toBeNull();
	});
});

describe("one request per radio, latest wins", () => {
	test("a newer intent waits in a slot of depth one and replaces an older one", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "lock" });
		expect(act.send(r, { kind: "move", target: B })).toEqual({
			ok: false,
			reason: "queued",
			replaced: false,
		});
		expect(
			act.send(radio({ lock: A, ownership: "own" }), {
				kind: "clear",
				completed: true,
			}),
		).toEqual({
			ok: false,
			reason: "queued",
			replaced: true,
		});
		// Nothing waiting is sent, and nothing is handed out while unsettled.
		expect(be.sent).toHaveLength(1);
		expect(act.takeQueued(r)).toBeNull();
		await reply(0, { kind: "success" });
		be.matchResult = done;
		expect(act.settle(p, { observation: be.look(r, true) }).state).toBe(
			"outcome",
		);
		expect(act.takeQueued(r)).toEqual({ kind: "clear", completed: true });
		expect(act.takeQueued(r)).toBeNull();
		expect(be.sent).toHaveLength(1);
	});

	test("a dropped intent is gone; another radio is not held", async () => {
		const r = radio();
		sendOk(r, { kind: "lock" });
		act.send(r, { kind: "move", target: B });
		act.dropQueued(r);
		sendOk(radio({ device: "/dev/5" }), { kind: "lock" });
		expect(be.sent).toHaveLength(2);
		await reply(0, {
			kind: "refused",
			refusal: { class: "retry", reason: "busy", error: "x" },
		});
		expect(act.settle(act.unsettled(r) as PendingRequest).state).toBe(
			"refused",
		);
		expect(act.takeQueued(r)).toBeNull();
	});
});

describe("settlement", () => {
	test("a received refusal settles at once and frees the radio", async () => {
		const p = sendOk(radio(), { kind: "lock" });
		await reply(0, {
			kind: "refused",
			refusal: { class: "reread", reason: "expect-mismatch", error: "x" },
		});
		expect(act.settle(p)).toMatchObject({
			state: "refused",
			refusal: { reason: "expect-mismatch" },
		});
		expect(act.unsettled(radio())).toBeNull();
		expect(be.matchCalls).toEqual([]);
	});

	test("a received success and the backend's outcome", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "lock" });
		await reply(0, { kind: "success" });
		be.matchResult = done;
		expect(act.settle(p, { observation: be.look(r, false) })).toEqual({
			state: "outcome",
			outcome: done,
		});
	});

	test("without a received success the backend's outcome is never consulted", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "lock" });
		be.matchResult = done;
		// No reply yet: an outcome in the observation could be another writer's.
		expect(act.settle(p, { observation: be.look(r, false) }).state).toBe(
			"pending",
		);
		await reply(0, { kind: "lost", detail: "NoReply" });
		expect(act.settle(p, { observation: be.look(r, true) })).toEqual({
			state: "unknown",
			why: "reply-lost",
		});
		expect(be.matchCalls).toEqual([]);
	});

	test("an observation sent before the request proves nothing", async () => {
		const r = radio();
		const early = be.look(r, true);
		const p = sendOk(r, { kind: "lock" });
		await reply(0, { kind: "success" });
		be.matchResult = done;
		expect(act.settle(p, { observation: early })).toEqual({
			state: "pending",
			stuck: false,
		});
		expect(be.matchCalls).toEqual([]);
	});

	test("a mismatching outcome is not taken", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "lock" });
		await reply(0, { kind: "success" });
		be.matchResult = "mismatch";
		expect(act.settle(p, { observation: be.look(r, false) })).toEqual({
			state: "unknown",
			why: "outcome-mismatch",
		});
	});

	test("a quiet daemon after a success without an outcome: read again", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "lock" });
		await reply(0, { kind: "success" });
		expect(act.settle(p, { observation: be.look(r, false) }).state).toBe(
			"pending",
		);
		expect(act.settle(p, { observation: be.look(r, true) })).toEqual({
			state: "unknown",
			why: "outcome-missing",
		});
	});

	test("after a reconnect, quiet proves nothing until 1 s past not-after", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "lock" });
		be.epoch += 1;
		await reply(0, { kind: "lost", detail: "bus connection ended" });
		be.now = p.notAfterMs + FENCE_MARGIN_MS - 10;
		expect(act.settle(p, { observation: be.look(r, true) }).state).toBe(
			"pending",
		);
		be.now = p.notAfterMs + FENCE_MARGIN_MS;
		expect(act.settle(p, { observation: be.look(r, true) })).toEqual({
			state: "unknown",
			why: "reply-lost",
		});
	});

	test("another radio's observation does not settle it", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "lock" });
		await reply(0, { kind: "lost", detail: "x" });
		expect(
			act.settle(p, {
				observation: be.look({ daemon: ":1.7", device: "/dev/5" }, true),
			}).state,
		).toBe("pending");
	});

	test("a new daemon or a new activation ends it", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "move", target: B });
		await reply(0, { kind: "success" });
		expect(act.settle(p, { activation: "/ac/2" })).toEqual({
			state: "ended",
			why: "activation-changed",
		});
		const q = sendOk(r, { kind: "move", target: B });
		be.current = ":1.90";
		expect(act.settle(q)).toEqual({ state: "ended", why: "nm-restarted" });
	});

	test("unsettled after 14 s is stuck, and still holds the radio", async () => {
		const r = radio();
		const p = sendOk(r, { kind: "move", target: B });
		await reply(0, { kind: "success" });
		be.now += SETTLE_BOUND_MS;
		expect(act.settle(p, { observation: be.look(r, false) })).toEqual({
			state: "pending",
			stuck: false,
		});
		be.now += 1;
		expect(act.settle(p, { observation: be.look(r, false) })).toEqual({
			state: "pending",
			stuck: true,
		});
		expect(act.unsettled(r)).toBe(p);
	});
});
