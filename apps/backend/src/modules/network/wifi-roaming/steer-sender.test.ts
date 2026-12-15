import { describe, expect, test } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";
import {
	deadWhileAssociated,
	type ListState,
	nothingDelivers,
} from "./steer-receipt.ts";
import {
	FENCE_POLL_MS,
	FENCE_SAMPLE_MS,
	FENCE_WAIT_MS,
	type FenceBasis,
	REFRESH_SAMPLE_MS,
	SteerSender,
	type StreamView,
} from "./steer-sender.ts";

const SESSION = "0123456789abcdef0123456789abcdef";

type Link = {
	iface: string;
	/** Originals a second. */
	rate: number;
	acked?: number;
	ackAge?: number | null;
	gate?: "open" | "pulled" | "latched";
	reason?: string;
};

const reply = (
	second: number,
	links: Link[],
	over: Record<string, unknown> = {},
): SenderStats =>
	({
		mode: "enhanced",
		delivery_report: 1,
		sender_session_id: SESSION,
		snapshot_mono_ms: second * 1000,
		snapshot_clock: "monotonic",
		links: links.map((l, conn_id) => ({
			conn_id,
			iface: l.iface,
			ip: `192.0.2.${conn_id + 1}`,
			connected: true,
			timed_out: false,
			incarnation: 1,
			originals_sent_total: 1000 + l.rate * second,
			originals_settled_total: 900 + (l.acked ?? l.rate) * second,
			originals_acked_total: 900 + (l.acked ?? l.rate) * second,
			...(l.ackAge === null
				? {}
				: { last_original_ack_age_ms: l.ackAge ?? 50 }),
			payload_gate: l.gate ?? "open",
			payload_gate_reason: l.reason,
			payload_gate_age_ms: 600_000,
		})),
		...over,
	}) as unknown as SenderStats;

const CARRY: Link[] = [
	{ iface: "wlanA", rate: 10 },
	{ iface: "wlanB", rate: 90 },
];

function setup() {
	const world = {
		now: 0,
		stream: { state: "streaming", epoch: 4 } as StreamView,
		lists: { adoptedMs: 0, pending: false } as ListState,
		polls: 0,
		onPoll: (): void => undefined,
	};
	const sender = new SteerSender({
		now: () => world.now,
		poll: async () => {
			world.polls++;
			world.onPoll();
		},
		wait: async (ms) => {
			world.now += ms;
		},
		stream: () => world.stream,
		lists: () => world.lists,
	});
	const feed = (from: number, to: number, links: Link[] = CARRY) => {
		for (let s = from; s <= to; s++) sender.note(reply(s, links));
		world.now = to * 1000 + 100;
	};
	return { world, sender, feed };
}

const planned = (sender: SteerSender) => {
	const r = sender.receipt({ mover: "wlanA", path: "in-bond" });
	if (!r.ok) throw new Error(r.reason);
	return { kind: "planned", epoch: 4, baseline: r.baseline } as const;
};

describe("the stream's state", () => {
	test("idle, streaming, and not known", () => {
		const { world, sender, feed } = setup();
		expect(sender.state()).toBe("unavailable");
		feed(1, 3);
		expect(sender.state()).toBe("streaming");
		world.now += 1_401;
		expect(sender.state()).toBe("unavailable");
		world.stream = { state: "idle", epoch: 4 };
		expect(sender.state()).toBe("idle");
	});

	test("a reply without the fields is no report, and forgets what came before", () => {
		const { sender, feed } = setup();
		expect(sender.complete).toBeNull();
		feed(1, 3);
		expect(sender.complete).toBe(true);
		sender.note(reply(4, CARRY, { snapshot_clock: "process" }));
		expect(sender.complete).toBe(false);
		expect(sender.history.newest).toBeUndefined();
		sender.note(null);
		expect(sender.complete).toBeNull();
	});

	test("a sender that is gone takes its reports along", () => {
		const { sender, feed } = setup();
		feed(1, 3);
		sender.note(null);
		expect(sender.history.newest).toBeUndefined();
		expect(sender.state()).toBe("unavailable");
	});
});

describe("the send fence by kind", () => {
	test("planned: passes on a fresh report, and says what stops it", () => {
		const { world, sender, feed } = setup();
		feed(1, 70);
		const basis = planned(sender);
		expect(sender.fence(basis)).toBeNull();
		world.lists = { adoptedMs: 0, pending: true };
		expect(sender.fence(basis)).toBe("list");
		world.lists = { adoptedMs: 70_000, pending: false };
		expect(sender.fence(basis)).toBe("list");
		world.lists = { adoptedMs: 0, pending: false };
		world.now = 70_000 + 951;
		expect(sender.fence(basis)).toBe("stayer-stale");
	});

	test("idle: void once a stream starts, or one ran since", () => {
		const { world, sender } = setup();
		const basis = { kind: "idle", epoch: 4 } as const;
		world.stream = { state: "idle", epoch: 4 };
		expect(sender.fence(basis)).toBeNull();
		world.stream = { state: "starting", epoch: 4 };
		expect(sender.fence(basis)).toBe("stream-started");
		world.stream = { state: "idle", epoch: 5 };
		expect(sender.fence(basis)).toBe("stream-started");
	});

	test("streaming: void once the stream ended or another one runs", () => {
		const { world, sender, feed } = setup();
		feed(1, 70);
		const basis = planned(sender);
		world.stream = { state: "idle", epoch: 4 };
		expect(sender.fence(basis)).toBe("stream-changed");
		world.stream = { state: "streaming", epoch: 5 };
		expect(sender.fence(basis)).toBe("stream-changed");
	});

	test("rescue and its setup lock, each by its own fence", () => {
		const { sender, feed } = setup();
		const dead = (ackAge: number | null = null): Link[] => [
			{ iface: "wlanA", rate: 20, acked: 0, ackAge },
			{ iface: "wlanB", rate: 90 },
		];
		feed(1, 5, dead());
		const trigger = deadWhileAssociated(sender.history, "wlanA", 5_100);
		if (trigger === null) throw new Error("no trigger");
		expect(sender.fence({ kind: "rescue", epoch: 4, trigger })).toBeNull();
		// The partner is the only link that delivers: it is not locked.
		const setup2 = {
			kind: "rescue-setup",
			epoch: 4,
			trigger,
			partner: "wlanB",
		} as const;
		expect(sender.fence(setup2)).toBe("no-other-link");
		feed(6, 9, CARRY);
		expect(sender.fence({ kind: "rescue", epoch: 4, trigger })).toBe(
			"recovered",
		);
	});

	test("probe: the outage still holds", () => {
		const { sender, feed } = setup();
		const none: Link[] = [
			{ iface: "wlanA", rate: 20, acked: 0, ackAge: null },
			{ iface: "wlanB", rate: 20, acked: 0, ackAge: null },
		];
		feed(1, 5, none);
		const outage = nothingDelivers(sender.history, 5_100);
		if (outage === null) throw new Error("no outage");
		feed(6, 6, none);
		expect(
			sender.fence({ kind: "probe", epoch: 4, outage, mover: "wlanA" }),
		).toBeNull();
		feed(7, 7, [{ ...none[0], ackAge: 10 } as Link, none[1] as Link]);
		expect(
			sender.fence({ kind: "probe", epoch: 4, outage, mover: "wlanA" }),
		).toBe("outage-over");
	});

	test("an unreadable clock passes nothing", () => {
		const { sender, feed } = setup();
		feed(1, 70);
		const basis = planned(sender);
		const blind = new SteerSender({
			now: () => undefined,
			poll: async () => undefined,
			wait: async () => undefined,
			stream: () => ({ state: "idle", epoch: 4 }),
			lists: () => ({ adoptedMs: 0, pending: false }),
		});
		expect(blind.fence(basis)).toBe("no-report");
		expect(blind.fence({ kind: "idle", epoch: 4 })).toBe("no-report");
		expect(blind.state()).toBe("idle");
	});
});

describe("a new sample before the send", () => {
	/** The sender samples on the second; a poll returns the last sample. */
	function sampling() {
		const s = setup();
		s.feed(1, 70);
		s.world.onPoll = () =>
			s.sender.note(reply(Math.floor(s.world.now / 1000), CARRY));
		return s;
	}

	test("from any moment in the second, the fence then passes", async () => {
		for (let ms = 0; ms < 1_000; ms += 10) {
			const { world, sender } = sampling();
			world.now = 70_000 + ms;
			const basis = planned(sender);
			expect(await sender.refresh()).toBe(true);
			const age = world.now - (sender.history.newest?.sampledMs ?? 0);
			expect(age).toBeLessThanOrEqual(REFRESH_SAMPLE_MS);
			// What is read between here and the send may take this long.
			world.now += FENCE_SAMPLE_MS - REFRESH_SAMPLE_MS;
			expect(sender.fence(basis)).toBeNull();
		}
	});

	test("the sample itself is at most 400 ms old, however fresh its ACKs", () => {
		const none: Link[] = [
			{ iface: "wlanA", rate: 20, acked: 0, ackAge: null },
			{ iface: "wlanB", rate: 20, acked: 0, ackAge: null },
		];
		const one: Link[] = [
			{ iface: "wlanA", rate: 20, acked: 0, ackAge: null },
			{ iface: "wlanB", rate: 90 },
			{ iface: "usb0", rate: 90 },
		];
		const at = (
			links: Link[],
			basis: (s: SteerSender) => FenceBasis | null,
		) => {
			const { world, sender, feed } = setup();
			feed(1, 70, links);
			const b = basis(sender);
			if (b === null) throw new Error("nothing to check");
			feed(71, 71, links);
			world.now = 71_400;
			expect(sender.fence(b)).toBeNull();
			world.now = 71_401;
			expect(sender.fence(b)).toBe("report-old");
		};
		const trigger = (s: SteerSender) =>
			deadWhileAssociated(s.history, "wlanA", 70_100);
		at(CARRY, planned);
		at(one, (s) => {
			const t = trigger(s);
			return t && { kind: "rescue", epoch: 4, trigger: t };
		});
		at(one, (s) => {
			const t = trigger(s);
			return (
				t && {
					kind: "rescue-setup",
					epoch: 4,
					trigger: t,
					partner: "wlanB",
				}
			);
		});
		at(none, (s) => {
			const outage = nothingDelivers(s.history, 70_100);
			return outage && { kind: "probe", epoch: 4, outage, mover: "wlanA" };
		});
	});

	test("without it, the last part of every second fails", () => {
		const { world, sender } = sampling();
		const basis = planned(sender);
		world.now = 70_000 + 960;
		expect(sender.fence(basis)).toBe("stayer-stale");
	});

	test("a sender that stopped sampling ends the wait", async () => {
		const { world, sender } = setup();
		world.now = 70_900;
		const start = world.now;
		expect(await sender.refresh()).toBe(false);
		expect(world.now - start).toBeLessThanOrEqual(
			FENCE_WAIT_MS + FENCE_POLL_MS,
		);
		expect(world.polls).toBeGreaterThan(5);
	});

	test("a sample from the future is not new", async () => {
		const { world, sender } = setup();
		world.now = 70_000;
		sender.note(reply(90, CARRY));
		expect(await sender.refresh()).toBe(false);
		expect(world.polls).toBeGreaterThan(5);
	});
});

describe("a stall move's fence", () => {
	test("stands on the stream and its epoch, not on a report", () => {
		const { world, sender } = setup();
		world.now = undefined as unknown as number;
		const basis = { kind: "stall", epoch: 4 } as const;
		expect(sender.fence(basis)).toBeNull();
		world.stream = { state: "streaming", epoch: 5 };
		expect(sender.fence(basis)).toBe("stream-changed");
		world.stream = { state: "idle", epoch: 4 };
		expect(sender.fence(basis)).toBe("stream-changed");
	});
});
