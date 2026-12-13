import { describe, expect, test } from "bun:test";

import {
	type ShaperApplyRequest,
	ShaperUnavailableError,
	UplinkShaperApplier,
} from "../modules/network/uplink-shaper/index.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import { FakeTcKernel, rootOnlyTc } from "./helpers/fake-tc-kernel.ts";

const request: ShaperApplyRequest = {
	mode: "streaming",
	uplinks: [
		{ ifname: "wwan0", mark: stableUplinkMark("a"), capBps: 4_000_000 },
	],
};

describe("qdisc ownership", () => {
	test.each(["mq", "fq_codel", "noqueue", "pfifo_fast"])(
		"takes over recognized %s and records it",
		async (kind) => {
			const log: string[] = [];
			const applier = new UplinkShaperApplier({
				...rootOnlyTc(kind),
				runTc: async (argv) => log.push(argv.join(" ")),
				readBacklog: async () => 0,
			});

			await applier.apply(request);

			expect(applier.recordedRoots()).toEqual({
				wwan0: { kind, handle: "0:" },
			});
			expect(log.length).toBeGreaterThan(0);
		},
	);

	test("rebuilds an inherited owned root once, then reapplies without tc mutations", async () => {
		const kernel = new FakeTcKernel({ wwan0: "fq_codel" });
		await kernel.runTc([
			"qdisc",
			"replace",
			"dev",
			"wwan0",
			"root",
			"handle",
			"ca00:",
			"prio",
		]);
		const log = kernel.commands;
		log.length = 0;
		const applier = new UplinkShaperApplier({
			readQdiscs: kernel.readQdiscs,
			readFilters: kernel.readFilters,
			runTc: kernel.runTc,
			readBacklog: async () => 0,
		});
		await applier.apply(request);
		const firstApply = [...log];
		await applier.apply(request);
		expect(firstApply[0]).toBe("qdisc del dev wwan0 root handle ca00:");
		expect(
			firstApply.filter((line) =>
				line.includes("qdisc replace dev wwan0 root handle ca00:"),
			),
		).toHaveLength(1);
		expect(log).toEqual(firstApply);
	});

	test("backend restart reloads the recorded default before reconciling its owned handle", async () => {
		// Deleting the owned root reattaches the device default, as the kernel
		// does; release then puts the recorded kind back over it.
		const kernel = new FakeTcKernel({ wwan0: "pfifo_fast" });
		await kernel.runTc([
			"qdisc",
			"replace",
			"dev",
			"wwan0",
			"root",
			"handle",
			"ca00:",
			"prio",
		]);
		const applier = new UplinkShaperApplier({
			readQdiscs: kernel.readQdiscs,
			readFilters: kernel.readFilters,
			runTc: kernel.runTc,
			readBacklog: async () => 0,
			readRecordedRoots: async () => ({ wwan0: { kind: "mq", handle: "0:" } }),
		});
		await applier.apply(request);
		expect(applier.recordedRoots()).toEqual({
			wwan0: { kind: "mq", handle: "0:" },
		});
		await applier.teardown();
		expect(kernel.commands.at(-1)).toBe(
			"qdisc add dev wwan0 root handle ca0f: mq",
		);
	});

	test("refuses an unrecognized custom root before any tc mutation", async () => {
		const log: string[] = [];
		const applier = new UplinkShaperApplier({
			...rootOnlyTc("tbf", "1:"),
			runTc: async (argv) => log.push(argv.join(" ")),
			readBacklog: async () => 0,
		});

		await expect(applier.apply(request)).rejects.toBeInstanceOf(
			ShaperUnavailableError,
		);
		expect(log).toEqual([]);
	});

	test("tc failures become typed shaper_unavailable after the automatic fallback", async () => {
		const applier = new UplinkShaperApplier({
			...rootOnlyTc("fq_codel"),
			runTc: async () => {
				throw new Error("tc refused");
			},
			readBacklog: async () => 0,
		});

		await expect(applier.apply(request)).rejects.toMatchObject({
			reason: "tc_apply_failed",
		});
	});

	test("a failed CAKE child probe automatically reports the HTB fallback", async () => {
		const log: string[] = [];
		const applier = new UplinkShaperApplier({
			...rootOnlyTc("fq_codel"),
			runTc: async (argv) => {
				const line = argv.join(" ");
				log.push(line);
				if (line.includes(" cake ")) throw new Error("sch_cake unavailable");
			},
			readBacklog: async () => 0,
		});

		expect(await applier.apply(request)).toBe("htb-fq_codel");
		expect(log.some((line) => line.includes(" htb "))).toBe(true);
	});

	test("teardown restores every recorded root in sequence", async () => {
		const kernel = new FakeTcKernel({ eth0: "mq", wwan0: "fq_codel" });
		const log = kernel.commands;
		const applier = new UplinkShaperApplier({
			readQdiscs: kernel.readQdiscs,
			readFilters: kernel.readFilters,
			runTc: kernel.runTc,
			readBacklog: async () => 0,
		});
		await applier.apply({
			...request,
			uplinks: [
				...request.uplinks,
				{ ifname: "eth0", mark: stableUplinkMark("b"), capBps: 4_000_000 },
			],
		});
		log.length = 0;
		await applier.teardown();
		// Deleting each owned root reattaches the default that was recorded.
		expect(log).toEqual([
			"qdisc del dev eth0 root handle ca00:",
			"qdisc del dev wwan0 root handle ca00:",
		]);
		expect(kernel.tree("eth0")).toEqual(["qdisc mq 0: root"]);
		expect(kernel.tree("wwan0")).toEqual(["qdisc fq_codel 0: root"]);
	});
});
