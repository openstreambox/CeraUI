import { describe, expect, test } from "bun:test";
import type { UplinkHealthOutcome } from "../modules/network/uplink-health/model.ts";
import type { UplinkHealthRuntimeCoreDeps } from "../modules/network/uplink-health/runtime-core.ts";
import { UplinkHealthRuntimeCore } from "../modules/network/uplink-health/runtime-core.ts";

/*
  Sender rows as measured on a ROCK 5B+ with a cellular modem and a wired
  uplink, reduced to the numbers health reads plus the two counters that show
  what the link did. Interface names and addresses are placeholders.
*/
type Row = {
	readonly rtt_ms: number;
	readonly nak_count: number;
	readonly weight_percent: number;
	readonly bitrate_bps: number;
	readonly bytes_sent_total: number;
};

const ROWS = {
	/** A link that carries part of the stream. */
	carrying: [
		{
			rtt_ms: 47,
			nak_count: 66,
			weight_percent: 66,
			bitrate_bps: 293_000,
			bytes_sent_total: 3_190_000,
		},
		{
			rtt_ms: 52,
			nak_count: 71,
			weight_percent: 85,
			bitrate_bps: 310_000,
			bytes_sent_total: 3_770_000,
		},
		{
			rtt_ms: 57,
			nak_count: 71,
			weight_percent: 45,
			bitrate_bps: 415_000,
			bytes_sent_total: 3_900_000,
		},
	],
	/** The same link after its bearer died: dropped by the sender, counters frozen. */
	deadBearer: [
		{
			rtt_ms: 0,
			nak_count: 0,
			weight_percent: 0,
			bitrate_bps: 0,
			bytes_sent_total: 3_940_000,
		},
	],
	/** A link the sender timed out with packets still unacknowledged. */
	timedOut: [
		{
			rtt_ms: 9,
			nak_count: 193,
			weight_percent: 0,
			bitrate_bps: 0,
			bytes_sent_total: 13_179_664,
		},
		{
			rtt_ms: 1,
			nak_count: 193,
			weight_percent: 0,
			bitrate_bps: 0,
			bytes_sent_total: 13_179_856,
		},
	],
	/** A registered spare the sender holds ready without sending media on it. */
	idleSpare: [
		{
			rtt_ms: 2,
			nak_count: 0,
			weight_percent: 52,
			bitrate_bps: 0,
			bytes_sent_total: 896,
		},
		{
			rtt_ms: 1,
			nak_count: 0,
			weight_percent: 48,
			bitrate_bps: 0,
			bytes_sent_total: 896,
		},
		{
			rtt_ms: 21,
			nak_count: 0,
			weight_percent: 29,
			bitrate_bps: 0,
			bytes_sent_total: 896,
		},
	],
	/** The first two seconds after a Start, before the link is registered. */
	beforeRegistration: [
		{
			rtt_ms: 0,
			nak_count: 0,
			weight_percent: 0,
			bitrate_bps: 0,
			bytes_sent_total: 64,
		},
	],
	/** Just registered: an equal share, and no round trip measured yet. */
	justRegistered: [
		{
			rtt_ms: 0,
			nak_count: 0,
			weight_percent: 50,
			bitrate_bps: 504,
			bytes_sent_total: 284,
		},
	],
} as const satisfies Record<string, readonly Row[]>;

const WIRED = "wan0";
const MODEM = "wwan0";
const START = 100_000;
const ROUND_MS = 5_000;

/** How the sender's snapshot reads in one round; fresh unless said otherwise. */
type Snapshot = { readonly stale?: boolean; readonly ageMs?: number };

function harness(more: readonly string[] = []) {
	let now = START;
	let rows: Record<string, readonly Row[]> = {};
	let snapshot: Snapshot = {};
	let target: string | undefined = "203.0.113.1";
	const answers: Record<string, UplinkHealthOutcome> = {
		[WIRED]: "success",
		[MODEM]: "success",
	};
	const probed: string[] = [];
	/** Probes that wait for `answer()`, in the order they were sent. */
	const held: Array<{ name: string; answer: () => void }> = [];
	let holding = false;
	// The modem comes last, so with more than three links its probe is in the
	// second batch of a round.
	const interfaces: Record<string, { ip: string }> = {
		[WIRED]: { ip: "192.0.2.1" },
		...Object.fromEntries(
			more.map((name, index) => [name, { ip: `192.0.2.${index + 2}` }]),
		),
		[MODEM]: { ip: "198.51.100.1" },
	};
	const core = new UplinkHealthRuntimeCore({
		now: () => now,
		interfaces: () => interfaces,
		streaming: () => true,
		telemetry: () => ({
			lastReadMs: now - (snapshot.ageMs ?? 0),
			links: Object.entries(rows).flatMap(([iface, list]) =>
				list.map((row, index) => ({
					iface,
					conn_id: `${iface}-${index}`,
					stale: snapshot.stale === true,
					...row,
				})),
			),
		}),
		resolveTarget: async () => target,
		probe: async (candidate: { name: string }) => {
			probed.push(candidate.name);
			if (holding)
				await new Promise<void>((answer) =>
					held.push({ name: candidate.name, answer }),
				);
			return answers[candidate.name] ?? "success";
		},
		publish: () => {},
		exclusionReason: () => undefined,
		candidates: () =>
			Object.entries(interfaces).map(([name, entry]) => ({
				name,
				ip: entry.ip,
				binding: { kind: "device" as const, ifname: name },
			})),
		identity: (iface: string) => ({
			kind: iface === MODEM ? ("cellular" as const) : ("ethernet" as const),
		}),
	} as unknown as UplinkHealthRuntimeCoreDeps);
	const record = (iface: string) =>
		core.records().find((entry) => entry.iface === iface);
	return {
		core,
		record,
		answers,
		/** The address the probe asks for does not resolve from here on. */
		loseTarget() {
			target = undefined;
		},
		/** One health round with these rows per interface; returns who was probed. */
		async round(
			next: Record<string, readonly Row[]>,
			read: Snapshot = {},
		): Promise<string[]> {
			rows = next;
			snapshot = read;
			probed.length = 0;
			await core.tick();
			now += ROUND_MS;
			return [...probed].sort();
		},
		/** Starts a round whose probes wait for `answer()`; 5 s pass meanwhile. */
		start(next: Record<string, readonly Row[]>): Promise<void> {
			rows = next;
			snapshot = {};
			holding = true;
			const done = core.tick();
			now += ROUND_MS;
			return done;
		},
		/** Lets the oldest (or newest) waiting probe of each interface answer. */
		async answer(names: readonly string[], newest = false): Promise<void> {
			for (const name of names) {
				const index = newest
					? held.findLastIndex((probe) => probe.name === name)
					: held.findIndex((probe) => probe.name === name);
				held.splice(index, 1)[0]?.answer();
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
		},
		waiting: (): readonly string[] => held.map((probe) => probe.name),
		state(iface: string) {
			const entry = record(iface);
			return entry === undefined
				? undefined
				: [entry.state, entry.reason, entry.weight];
		},
	};
}

const one = (list: readonly Row[], index: number): readonly Row[] => [
	list[index % list.length] as Row,
];

/**
 * The same rows with the loss counter where the stream left it. The shapes
 * above come from different streams, so their counters do not line up.
 */
const countedAt = (list: readonly Row[], nak_count: number): readonly Row[] =>
	list.map((row) => ({ ...row, nak_count }));

/** Both links carrying for `rounds` health rounds. */
async function carry(h: ReturnType<typeof harness>, rounds: number) {
	for (let index = 0; index < rounds; index++)
		expect(
			await h.round({
				[WIRED]: one(ROWS.carrying, index + 1),
				[MODEM]: one(ROWS.carrying, index),
			}),
		).toEqual([]);
}

describe("a sender row counts as a probe success only while the sender has the link", () => {
	for (const shape of ["deadBearer", "timedOut"] as const) {
		test(`a link the sender dropped is probed, and reads down when the probe fails (${shape})`, async () => {
			const h = harness();
			await carry(h, 6);
			expect(h.record(MODEM)?.probes.successes).toBe(6);
			h.answers[MODEM] = "failure";

			const dead = (index: number) => ({
				[WIRED]: one(ROWS.carrying, index),
				[MODEM]: one(ROWS[shape], index),
			});
			// The wired link still has its row and is never probed.
			expect(await h.round(dead(0))).toEqual([MODEM]);
			expect(h.record(MODEM)?.probes).toEqual({ successes: 0, failures: 1 });
			expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
			expect(await h.round(dead(1))).toEqual([MODEM]);
			expect(await h.round(dead(2))).toEqual([MODEM]);
			// Three failed rounds, 10 s after the first one.
			expect(h.state(MODEM)).toEqual(["down", "probe_failed", 0]);
			expect(h.state(WIRED)).toEqual(["up", undefined, 100]);
		});
	}

	test("a degraded link the sender dropped is not lifted back to up by its row", async () => {
		const h = harness();
		await carry(h, 2);
		// A burst of loss degrades the link, then its bearer dies.
		const lossy = [{ ...ROWS.carrying[0], nak_count: 400 }];
		await h.round({ [WIRED]: one(ROWS.carrying, 0), [MODEM]: lossy });
		expect(h.state(MODEM)).toEqual(["degraded", "passive_congestion", 25]);
		h.answers[MODEM] = "failure";
		for (let index = 0; index < 8; index++) {
			await h.round({
				[WIRED]: one(ROWS.carrying, index),
				[MODEM]: ROWS.deadBearer,
			});
			expect(h.record(MODEM)?.probes.successes).toBe(0);
			expect(h.record(MODEM)?.state).not.toBe("up");
		}
		expect(h.state(MODEM)).toEqual(["down", "probe_failed", 0]);
	});

	test("a carrying link is read from its row and not probed", async () => {
		const h = harness();
		h.answers[MODEM] = "failure";
		await carry(h, 12);
		expect(h.record(MODEM)?.probes).toEqual({ successes: 12, failures: 0 });
		expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
	});

	test("an idle registered spare is read from its row and not probed", async () => {
		const h = harness();
		// A probe would mark it down here: the row alone has to keep it up.
		h.answers[MODEM] = "failure";
		for (let index = 0; index < 12; index++)
			expect(
				await h.round({
					[WIRED]: one(ROWS.carrying, index),
					[MODEM]: one(ROWS.idleSpare, index),
				}),
			).toEqual([]);
		expect(h.record(MODEM)?.probes).toEqual({ successes: 12, failures: 0 });
		expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
	});

	test("a link in its first seconds after a Start is probed until it is registered", async () => {
		const h = harness();
		expect(
			await h.round({
				[WIRED]: ROWS.beforeRegistration,
				[MODEM]: ROWS.beforeRegistration,
			}),
		).toEqual([WIRED, MODEM]);
		expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
		// Registered with no round trip measured yet: the row counts already.
		h.answers[MODEM] = "failure";
		h.answers[WIRED] = "failure";
		for (let index = 0; index < 3; index++)
			expect(
				await h.round({
					[WIRED]: ROWS.justRegistered,
					[MODEM]: ROWS.justRegistered,
				}),
			).toEqual([]);
		expect(h.record(MODEM)?.probes).toEqual({ successes: 4, failures: 0 });
		expect(h.state(WIRED)).toEqual(["up", undefined, 100]);
	});

	test("every link inactive at once: healthy uplinks are probed and stay up", async () => {
		const h = harness();
		await carry(h, 6);
		// The receiver went away: the sender times out every link in the same
		// second, and has them back four rounds later. No loss report arrives
		// without a receiver, so the counters stand still.
		const gone = {
			[WIRED]: countedAt(ROWS.timedOut, 66),
			[MODEM]: countedAt(ROWS.timedOut, 71),
		};
		const probes: string[] = [];
		for (let index = 0; index < 4; index++) {
			probes.push(...(await h.round(gone)));
			expect(h.state(WIRED)).toEqual(["up", undefined, 100]);
			expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
		}
		// One probe per link and round, as on a box that is not streaming.
		expect(probes).toEqual([
			WIRED,
			MODEM,
			WIRED,
			MODEM,
			WIRED,
			MODEM,
			WIRED,
			MODEM,
		]);
		expect(h.record(MODEM)?.probes).toEqual({ successes: 10, failures: 0 });
		// Registered again: back to the rows, no probe.
		expect(
			await h.round({
				[WIRED]: ROWS.justRegistered,
				[MODEM]: ROWS.justRegistered,
			}),
		).toEqual([]);
		// The sender's loss counters start at 0 again with the new registration.
		const again = [{ ...ROWS.carrying[0], nak_count: 0 }];
		expect(await h.round({ [WIRED]: again, [MODEM]: again })).toEqual([]);
		expect(h.state(WIRED)).toEqual(["up", undefined, 100]);
		expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
	});

	for (const order of ["first", "last"] as const) {
		test(`an interface with one row the sender still has is read from that row (dropped row ${order})`, async () => {
			const h = harness();
			h.answers[MODEM] = "failure";
			// The dropped row froze at a round trip that would read degraded.
			const dropped = { ...ROWS.deadBearer[0], rtt_ms: 1_500 };
			for (let index = 0; index < 6; index++) {
				const live = one(ROWS.carrying, index);
				expect(
					await h.round({
						[WIRED]: one(ROWS.carrying, index),
						[MODEM]:
							order === "first" ? [dropped, ...live] : [...live, dropped],
					}),
				).toEqual([]);
			}
			// The row with a share speaks for the interface, the other not at all.
			expect(h.record(MODEM)?.probes).toEqual({ successes: 6, failures: 0 });
			expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
		});
	}

	test("an active link whose share rounds to 0 keeps its loss window and reads degraded", async () => {
		const h = harness();
		await carry(h, 2);
		// Congested: the sender still has the link, at a share below half a
		// percent. Its loss goes on, 30 reports in two rounds.
		const crowded = (nak_count: number, weight_percent: number) => ({
			[WIRED]: one(ROWS.carrying, 0),
			[MODEM]: [{ ...ROWS.carrying[0], nak_count, weight_percent }],
		});
		expect(await h.round(crowded(81, 0))).toEqual([MODEM]);
		expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
		// The probe answers, and the row still shows the loss.
		expect(await h.round(crowded(101, 0))).toEqual([MODEM]);
		expect(h.state(MODEM)).toEqual(["degraded", "passive_congestion", 25]);
		// The share flickers between 0 and 1 while the loss goes on.
		for (let index = 0; index < 8; index++) {
			expect(await h.round(crowded(131 + index * 30, index % 2))).toEqual(
				index % 2 === 0 ? [MODEM] : [],
			);
			expect(h.state(MODEM)).toEqual(["degraded", "passive_congestion", 25]);
		}
	});

	test("a long round trip on a link at weight 0 reads degraded while the probe answers", async () => {
		const h = harness();
		await carry(h, 2);
		const slow = [{ ...ROWS.carrying[1], rtt_ms: 1_500, weight_percent: 0 }];
		expect(
			await h.round({ [WIRED]: one(ROWS.carrying, 0), [MODEM]: slow }),
		).toEqual([MODEM]);
		expect(h.state(MODEM)).toEqual(["degraded", "passive_congestion", 25]);
	});

	test("a dropped link that froze at a long round trip and fresh loss still reads down", async () => {
		const h = harness();
		await carry(h, 6);
		h.answers[MODEM] = "failure";
		// What a dying bearer leaves behind: the last round trip and a burst of
		// loss. Neither holds the link as degraded once the probe fails.
		const frozen = [{ ...ROWS.timedOut[0], rtt_ms: 1_500 }];
		for (let index = 0; index < 3; index++) {
			expect(
				await h.round({ [WIRED]: one(ROWS.carrying, index), [MODEM]: frozen }),
			).toEqual([MODEM]);
			expect(h.record(MODEM)?.probes).toEqual({
				successes: 0,
				failures: index + 1,
			});
		}
		expect(h.state(MODEM)).toEqual(["down", "probe_failed", 0]);
	});

	test("a link that lost packets right before it was dropped reads degraded until the loss is 10 s old", async () => {
		const h = harness();
		await carry(h, 2);
		const dropped = {
			[WIRED]: one(ROWS.carrying, 0),
			[MODEM]: one(ROWS.timedOut, 0),
		};
		// 122 loss reports since the last row, and the device's probe answers.
		expect(await h.round(dropped)).toEqual([MODEM]);
		expect(h.state(MODEM)).toEqual(["degraded", "passive_congestion", 25]);
		expect(await h.round(dropped)).toEqual([MODEM]);
		// From here the probe alone decides: five answers bring the link back.
		for (let index = 0; index < 4; index++) {
			expect(await h.round(dropped)).toEqual([MODEM]);
			expect(h.record(MODEM)?.state).toBe("degraded");
		}
		expect(await h.round(dropped)).toEqual([MODEM]);
		expect(h.record(MODEM)?.probes).toEqual({ successes: 5, failures: 0 });
		expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
	});

	test("without a probe target a row at weight 0 leaves the record as it is", async () => {
		const h = harness();
		await carry(h, 6);
		const before = h.record(MODEM);
		h.loseTarget();
		// The round has nothing to probe with, and the row is no evidence.
		for (let index = 0; index < 4; index++)
			expect(
				await h.round({
					[WIRED]: one(ROWS.carrying, index),
					[MODEM]: ROWS.deadBearer,
				}),
			).toEqual([]);
		expect(h.record(MODEM)).toEqual(before);
	});

	test("a stale row at weight 0 reads degraded and an expired one down, as before", async () => {
		const h = harness();
		await carry(h, 2);
		const dead = { [WIRED]: one(ROWS.carrying, 0), [MODEM]: ROWS.deadBearer };
		// A snapshot the sender marked stale is judged as it always was.
		expect(await h.round(dead, { stale: true })).toEqual([]);
		expect(h.state(MODEM)).toEqual(["degraded", "passive_congestion", 25]);
		// So is one that was last read 15 s ago.
		expect(await h.round(dead, { ageMs: 15_000 })).toEqual([]);
		expect(h.state(MODEM)).toEqual(["down", "definitive_loss", 0]);
		expect(h.state(WIRED)).toEqual(["down", "definitive_loss", 0]);
	});

	describe("more links than one probe batch holds", () => {
		const others = ["wan1", "wan2"];
		const first = [WIRED, ...others];
		const rowsFor = (list: readonly Row[]) =>
			Object.fromEntries([...first, MODEM].map((iface) => [iface, list]));
		// The receiver went away and the modem's bearer died with it.
		const gone = rowsFor(countedAt(ROWS.timedOut, 71));
		async function streaming() {
			const h = harness(others);
			for (let index = 0; index < 2; index++)
				expect(await h.round(rowsFor(one(ROWS.carrying, index)))).toEqual([]);
			h.answers[MODEM] = "failure";
			return h;
		}

		test("the link in the second batch is judged in every round, also when rounds overlap", async () => {
			const h = await streaming();
			// Three probes run at a time, so the modem's waits for the first
			// three, and the next round starts before this one is through.
			const rounds = [h.start(gone), h.start(gone), h.start(gone)];
			await h.answer([]);
			expect(h.waiting()).toEqual([...first, ...first, ...first]);
			for (let index = 0; index < 3; index++) {
				await h.answer(first);
				expect(h.waiting().filter((name) => name === MODEM)).toEqual([MODEM]);
				await h.answer([MODEM]);
				expect(h.record(MODEM)?.probes).toEqual({
					successes: 0,
					failures: index + 1,
				});
			}
			await Promise.all(rounds);
			expect(h.state(MODEM)).toEqual(["down", "probe_failed", 0]);
			for (const iface of first)
				expect(h.state(iface)).toEqual(["up", undefined, 100]);
		});

		test("a round overtaken by a newer one adds no second answer", async () => {
			const h = await streaming();
			// The first round's probes hang. The second round is through before
			// they answer, and the first then has nothing left to say.
			const slow = h.start(gone);
			const quick = h.start(gone);
			await h.answer([]);
			await h.answer(first, true);
			await h.answer([MODEM]);
			await quick;
			expect(h.record(MODEM)?.probes).toEqual({ successes: 0, failures: 1 });
			await h.answer(first);
			await slow;
			expect(h.waiting()).toEqual([]);
			expect(h.record(MODEM)?.probes).toEqual({ successes: 0, failures: 1 });
			expect(h.record(WIRED)?.probes).toEqual({ successes: 3, failures: 0 });
			expect(h.state(MODEM)).toEqual(["up", undefined, 100]);
		});
	});
});
