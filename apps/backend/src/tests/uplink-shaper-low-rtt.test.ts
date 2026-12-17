import { describe, expect, test } from "bun:test";

import {
	advanceAimd,
	SHAPER_CONFIG,
	UplinkShaperApplier,
	UplinkShaperCoordinator,
} from "../modules/network/uplink-shaper/index.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import { FakeTcKernel } from "./helpers/fake-tc-kernel.ts";

const shared = [
	{ identity: "wired", ifname: "eth0", mark: stableUplinkMark("wired") },
] as const;
const TICKS_PER_HOUR = 3_600_000 / SHAPER_CONFIG.tickMs;

/** Deterministic jitter: a 3.4 ms LAN path whose samples spread 3.0–6.0 ms. */
function lanRtt(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		const unit = state / 2_147_483_648;
		// Mostly 3.0–4.2 ms, one sample in ten up to 6.0 ms.
		return unit < 0.9 ? 3 + unit * 1.33 : 4.2 + (unit - 0.9) * 18;
	};
}

interface TickRecord {
	readonly baselineRttMs: number;
	readonly rttMs: number;
	readonly nakDelta: number;
	readonly backlogBytes: number;
	readonly capBps: number;
}

/**
 * One hour of streaming ticks through the coordinator, the applier and the
 * fake kernel. Every tc command is one journal line on a box (run() logs it),
 * so the command count is the shaper's log lines for the hour.
 */
async function streamOneHour(nextRtt: () => number): Promise<{
	commands: string[];
	ticks: TickRecord[];
}> {
	const kernel = new FakeTcKernel({ eth0: "fq_codel" });
	const applier = new UplinkShaperApplier({
		readQdiscs: kernel.readQdiscs,
		readFilters: kernel.readFilters,
		runTc: kernel.runTc,
		readBacklog: async () => 0,
	});
	const ticks: TickRecord[] = [];
	let baselineRttMs: number | undefined;
	const coordinator = new UplinkShaperCoordinator({
		apply: async (request) => {
			await applier.apply(request);
			const capBps = request.uplinks[0]?.capBps ?? 0;
			const last = ticks.at(-1);
			if (last !== undefined) ticks[ticks.length - 1] = { ...last, capBps };
		},
		readBacklog: (ifname) => applier.clientBacklog(ifname),
	});
	for (let tick = 0; tick < TICKS_PER_HOUR; tick++) {
		const rttMs = nextRtt();
		// The coordinator takes the first streaming sample after bootstrap as
		// its baseline; record the same value per tick for the report.
		if (tick === 1) baselineRttMs = rttMs;
		ticks.push({
			baselineRttMs: baselineRttMs ?? 0,
			rttMs,
			nakDelta: 0,
			backlogBytes: 0,
			capBps: 0,
		});
		await coordinator.update({
			streaming: true,
			sharedUplinks: shared,
			telemetry: [{ iface: "eth0", rttMs, nakCount: 0, stale: false }],
		});
	}
	return { commands: kernel.commands, ticks };
}

describe("a stable low-RTT path holds one cap", () => {
	test("jitter of a few milliseconds on a 3.4 ms path is not congestion", () => {
		const sample = {
			stale: false,
			baselineRttMs: 3.4,
			nakDelta: 0,
			backlogBytes: 0,
			backlogTicks: 0,
		};
		for (const rttMs of [4.6, 6, 3.4 + SHAPER_CONFIG.rttInflationMinMs - 0.1]) {
			expect(advanceAimd(10_000_000, { ...sample, rttMs })).toMatchObject({
				congested: false,
				capBps: 10_500_000,
			});
		}
		// A real standing queue on the same path still cuts.
		expect(
			advanceAimd(10_000_000, {
				...sample,
				rttMs: 3.4 + SHAPER_CONFIG.rttInflationMinMs,
			}),
		).toMatchObject({ congested: true, capBps: 7_000_000 });
	});

	test("the ratio still decides on a cellular baseline", () => {
		const sample = {
			stale: false,
			baselineRttMs: 60,
			nakDelta: 0,
			backlogBytes: 0,
			backlogTicks: 0,
		};
		expect(advanceAimd(10_000_000, { ...sample, rttMs: 80 }).congested).toBe(
			false,
		);
		expect(
			advanceAimd(10_000_000, {
				...sample,
				rttMs: 60 * SHAPER_CONFIG.rttInflationRatio,
			}).congested,
		).toBe(true);
	});

	test("an hour on a jittery 3.4 ms path climbs once to the ceiling and then issues no tc command", async () => {
		const { commands, ticks } = await streamOneHour(lanRtt(7));
		// Every cap cut in the hour, with the inputs the controller saw.
		const cuts = ticks.filter(
			(tick, index) =>
				index > 0 && tick.capBps < (ticks[index - 1]?.capBps ?? 0),
		);
		expect(cuts).toEqual([]);
		// The jitter is real: some samples exceed 1.35 times the baseline.
		expect(
			ticks.some(
				(tick) =>
					tick.baselineRttMs > 0 &&
					tick.rttMs / tick.baselineRttMs >= SHAPER_CONFIG.rttInflationRatio,
			),
		).toBe(true);
		const climb =
			(SHAPER_CONFIG.ceilingBps - SHAPER_CONFIG.bootstrapCapBps) /
			SHAPER_CONFIG.additiveStepBps;
		// Prio, local band, filter and the bootstrap CAKE over the kernel
		// default, then one cap replace per additive step. Before the absolute
		// floor this hour issued 522 commands: 51 cuts on 4.6 to 6 ms samples with
		// no NAK and no backlog, and a cap replace on nearly every other tick.
		expect(commands).toHaveLength(4 + climb);
		expect(ticks.at(-1)?.capBps).toBe(SHAPER_CONFIG.ceilingBps);
		const held = ticks.slice(climb + 2);
		expect(held.every((tick) => tick.capBps === SHAPER_CONFIG.ceilingBps)).toBe(
			true,
		);
	});
});
