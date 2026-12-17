import { describe, expect, test } from "bun:test";

import {
	NoRootQdiscError,
	type QdiscTree,
	SHAPER_CONFIG,
	type ShaperApplyRequest,
	UplinkShaperApplier,
} from "../modules/network/uplink-shaper/index.ts";
import { parseQdiscTree } from "../modules/network/uplink-shaper/tc-runtime.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import { FakeTcKernel } from "./helpers/fake-tc-kernel.ts";

const mark = stableUplinkMark("wired");
const hexMark = (value: number): string =>
	`0x${(value >>> 0).toString(16).padStart(8, "0")}`;
const filterHandle = `${hexMark(mark)}/${hexMark(SHAPER_CONFIG.markMask)}`;

const idle: ShaperApplyRequest = {
	mode: "idle",
	uplinks: [{ ifname: "eth0", mark, capBps: 4_000_000 }],
};
const streaming = (capBps: number): ShaperApplyRequest => ({
	mode: "streaming",
	uplinks: [{ ifname: "eth0", mark, capBps }],
});

const PRIO =
	"qdisc replace dev eth0 root handle ca00: prio bands 2 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0";
const LOCAL_BAND = "qdisc replace dev eth0 parent ca00:1 handle ca10: fq_codel";
const CLIENT_FILTER = `filter replace dev eth0 parent ca00: protocol all priority 10 handle ${filterHandle} fw flowid ca00:2`;
const cake = (capBps: number): string =>
	`qdisc replace dev eth0 parent ca00:2 handle ca20: cake bandwidth ${capBps}bit`;
const IDLE_ROOT = "qdisc replace dev eth0 root handle ca00: fq_codel";
const DELETE_ROOT = "qdisc del dev eth0 root handle ca00:";

const CAKE_TREE = [
	"qdisc prio ca00: root",
	"qdisc fq_codel ca10: parent ca00:1",
	"qdisc cake ca20: parent ca00:2",
	`filter parent ca00: pref 10 handle ${filterHandle} flowid ca00:2`,
];
const HTB_TREE = [
	"qdisc prio ca00: root",
	"qdisc fq_codel ca10: parent ca00:1",
	"qdisc htb ca20: parent ca00:2",
	"qdisc fq_codel ca30: parent ca20:1",
	"class ca20:1 parent ca20:",
	`filter parent ca00: pref 10 handle ${filterHandle} flowid ca00:2`,
];

function applierFor(kernel: FakeTcKernel): UplinkShaperApplier {
	return new UplinkShaperApplier({
		readQdiscs: kernel.readQdiscs,
		readFilters: kernel.readFilters,
		runTc: kernel.runTc,
		readBacklog: async () => 0,
	});
}

describe("uplink shaper tree transitions against kernel qdisc rules", () => {
	test("idle → streaming → idle swaps the root kind with the exact tc sequence", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);

		await applier.apply(idle);
		await applier.apply(idle);
		expect(kernel.commands).toEqual([IDLE_ROOT]);
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel ca00: root"]);

		kernel.commands.length = 0;
		expect(await applier.apply(streaming(4_000_000))).toBe("cake");
		expect(kernel.commands).toEqual([
			DELETE_ROOT,
			PRIO,
			LOCAL_BAND,
			CLIENT_FILTER,
			cake(4_000_000),
		]);
		expect(kernel.tree("eth0")).toEqual(CAKE_TREE);

		kernel.commands.length = 0;
		await applier.apply(streaming(4_500_000));
		await applier.apply(streaming(4_500_000));
		expect(kernel.commands).toEqual([cake(4_500_000)]);
		expect(kernel.qdiscArgv("eth0", "ca20:")).toBe(cake(4_500_000));

		kernel.commands.length = 0;
		await applier.apply(idle);
		expect(kernel.commands).toEqual([DELETE_ROOT, IDLE_ROOT]);
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel ca00: root"]);
		expect(applier.recordedRoots()).toEqual({
			eth0: { kind: "fq_codel", handle: "0:" },
		});
	});

	test("a failure halfway through the streaming tree rolls back to the device default", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		await applier.apply(idle);
		kernel.commands.length = 0;
		kernel.refuse((line) =>
			line.startsWith("filter ")
				? 'Error: Filter kind "fw" not found.'
				: undefined,
		);

		await expect(applier.apply(streaming(4_000_000))).rejects.toMatchObject({
			reason: "tc_apply_failed",
		});
		// Both algorithms were tried; each attempt removed its partial tree.
		expect(kernel.commands).toEqual([
			DELETE_ROOT,
			PRIO,
			LOCAL_BAND,
			CLIENT_FILTER,
			DELETE_ROOT,
			PRIO,
			LOCAL_BAND,
			CLIENT_FILTER,
			DELETE_ROOT,
		]);
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel 0: root"]);

		// The next attempt starts from the clean default and builds the whole tree.
		kernel.refuse(undefined);
		kernel.commands.length = 0;
		expect(await applier.apply(streaming(4_000_000))).toBe("cake");
		expect(kernel.commands).toEqual([
			PRIO,
			LOCAL_BAND,
			CLIENT_FILTER,
			cake(4_000_000),
		]);
		expect(kernel.tree("eth0")).toEqual(CAKE_TREE);
	});

	test("a refused CAKE child falls back to HTB on a fresh tree and keeps it for the stream", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		kernel.refuse((line) =>
			line.includes(" cake ")
				? "Error: Specified qdisc kind is unknown."
				: undefined,
		);

		expect(await applier.apply(streaming(4_000_000))).toBe("htb-fq_codel");
		expect(kernel.tree("eth0")).toEqual(HTB_TREE);
		expect(kernel.commands.filter((line) => line === DELETE_ROOT)).toHaveLength(
			1,
		);

		kernel.commands.length = 0;
		expect(await applier.apply(streaming(4_500_000))).toBe("htb-fq_codel");
		expect(kernel.commands).toEqual([
			"class replace dev eth0 parent ca20: classid ca20:1 htb rate 4500000bit ceil 4500000bit",
		]);

		// The next stream probes CAKE again, after an idle period.
		kernel.refuse(undefined);
		await applier.apply(idle);
		kernel.commands.length = 0;
		expect(await applier.apply(streaming(4_000_000))).toBe("cake");
		expect(kernel.tree("eth0")).toEqual(CAKE_TREE);
	});

	test("a CAKE child refused mid-stream replaces the tree instead of grafting HTB over CAKE", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		await applier.apply(streaming(4_000_000));
		kernel.refuse((line) =>
			line.includes(" cake ") ? "Error: cake: bandwidth refused." : undefined,
		);

		expect(await applier.apply(streaming(4_500_000))).toBe("htb-fq_codel");
		expect(kernel.tree("eth0")).toEqual(HTB_TREE);
	});

	test("a backend restart reconciles a stale owned tree of another kind", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		await applierFor(kernel).apply(idle);
		kernel.commands.length = 0;

		const restarted = new UplinkShaperApplier({
			readQdiscs: kernel.readQdiscs,
			readFilters: kernel.readFilters,
			runTc: kernel.runTc,
			readBacklog: async () => 0,
			readRecordedRoots: async () => ({
				eth0: { kind: "fq_codel", handle: "0:" },
			}),
		});
		expect(await restarted.apply(streaming(4_000_000))).toBe("cake");
		expect(kernel.commands[0]).toBe(DELETE_ROOT);
		expect(kernel.tree("eth0")).toEqual(CAKE_TREE);
	});

	test("a tree reset outside the shaper is rebuilt on the next tick", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		await applier.apply(streaming(4_000_000));
		await kernel.runTc([
			"qdisc",
			"del",
			"dev",
			"eth0",
			"root",
			"handle",
			"ca00:",
		]);
		kernel.commands.length = 0;

		await applier.apply(streaming(4_000_000));
		expect(kernel.commands).toEqual([
			PRIO,
			LOCAL_BAND,
			CLIENT_FILTER,
			cake(4_000_000),
		]);
	});

	test("teardown after streaming restores the recorded default without leftovers", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		await applier.apply(idle);
		await applier.apply(streaming(4_000_000));
		await applier.teardown();
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel 0: root"]);
	});

	test("a rollback on a noqueue device leaves nothing to restore and releases the record", async () => {
		const kernel = new FakeTcKernel({ eth0: "noqueue" });
		const applier = applierFor(kernel);
		kernel.refuse((line) =>
			line.startsWith("filter ") ? "Error: fw refused." : undefined,
		);
		await expect(applier.apply(streaming(4_000_000))).rejects.toMatchObject({
			reason: "tc_apply_failed",
		});
		expect(kernel.tree("eth0")).toEqual(["qdisc noqueue 0: root"]);
		kernel.refuse(undefined);

		// Dropping the uplink and stopping both succeed on the untouched default.
		await applier.apply({ mode: "idle", uplinks: [] });
		expect(applier.recordedRoots()).toEqual({});
		await applier.apply(streaming(4_000_000));
		await expect(applier.teardown()).resolves.toBeUndefined();
		expect(kernel.tree("eth0")).toEqual(["qdisc noqueue 0: root"]);
		expect(applier.recordedRoots()).toEqual({});
	});

	test("a foreign root installed after the shaper recorded the device is never replaced", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		await applier.apply(idle);
		await kernel.runTc([
			"qdisc",
			"replace",
			"dev",
			"eth0",
			"root",
			"handle",
			"1:",
			"tbf",
		]);
		kernel.commands.length = 0;

		await expect(applier.apply(streaming(4_000_000))).rejects.toMatchObject({
			reason: "foreign_qdisc",
		});
		expect(kernel.commands).toEqual([]);
		await applier.teardown();
		expect(kernel.commands).toEqual([]);
		expect(kernel.tree("eth0")).toEqual(["qdisc tbf 1: root"]);
	});

	test("a changed uplink mark leaves exactly one client filter", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		await applier.apply(streaming(4_000_000));
		const moved = stableUplinkMark("wired-moved");
		await applier.apply({
			mode: "streaming",
			uplinks: [{ ifname: "eth0", mark: moved, capBps: 4_000_000 }],
		});
		expect(
			kernel.tree("eth0").filter((line) => line.startsWith("filter ")),
		).toEqual([
			`filter parent ca00: pref 10 handle ${hexMark(moved)}/${hexMark(SHAPER_CONFIG.markMask)} flowid ca00:2`,
		]);
	});

	test("a failure on one interface still brings the other interfaces to the new mode", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel", wwan0: "fq_codel" });
		const applier = applierFor(kernel);
		const both = (mode: "idle" | "streaming"): ShaperApplyRequest => ({
			mode,
			uplinks: [
				{ ifname: "eth0", mark, capBps: 4_000_000 },
				{ ifname: "wwan0", mark: stableUplinkMark("cell"), capBps: 4_000_000 },
			],
		});
		await applier.apply(both("streaming"));
		kernel.refuse((line) =>
			line.startsWith("qdisc del dev eth0 ") ? "Error: busy." : undefined,
		);

		await expect(applier.apply(both("idle"))).rejects.toThrow();
		expect(kernel.tree("wwan0")).toEqual(["qdisc fq_codel ca00: root"]);
	});

	test("a client qdisc removed outside the shaper is rebuilt on the next tick", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		await applier.apply(streaming(4_000_000));
		await kernel.runTc(["qdisc", "del", "dev", "eth0", "parent", "ca00:2"]);
		expect(kernel.tree("eth0")).not.toContain("qdisc cake ca20: parent ca00:2");

		expect(await applier.apply(streaming(4_000_000))).toBe("cake");
		expect(kernel.tree("eth0")).toEqual(CAKE_TREE);
	});

	test("teardown releases an idle root and a tree inherited without a record", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const idleOwner = applierFor(kernel);
		await idleOwner.apply(idle);
		await idleOwner.teardown();
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel 0: root"]);

		// A restart that lost its record still removes the tree it finds.
		await applierFor(kernel).apply(streaming(4_000_000));
		const restarted = applierFor(kernel);
		await restarted.apply(streaming(4_000_000));
		await restarted.teardown();
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel 0: root"]);
	});

	test("a tc call that fails after the kernel accepted the root still removes it", async () => {
		const kernel = new FakeTcKernel({ eth0: "fq_codel" });
		const applier = applierFor(kernel);
		kernel.failAfter((line) =>
			line.startsWith("qdisc replace dev eth0 root handle ca00: prio")
				? "timed out"
				: undefined,
		);

		await expect(applier.apply(streaming(4_000_000))).rejects.toMatchObject({
			reason: "tc_apply_failed",
		});
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel 0: root"]);
	});

	test("an interface first read by the HTB fallback is recorded before it is changed", async () => {
		const kernel = new FakeTcKernel({ wan0: "fq_codel", wan1: "fq_codel" });
		const written: Record<string, unknown>[] = [];
		let wan0Reads = 0;
		const applier = new UplinkShaperApplier({
			readQdiscs: async (ifname) => {
				if (ifname === "wan0" && wan0Reads++ === 0)
					throw new Error("Command failed: tc: busy");
				return await kernel.readQdiscs(ifname);
			},
			readFilters: kernel.readFilters,
			runTc: kernel.runTc,
			readBacklog: async () => 0,
			writeRecordedRoots: async (roots) => {
				written.push(roots);
			},
		});
		kernel.refuse((line) =>
			line.startsWith("qdisc replace dev wan1 parent ca00:2 handle ca20: cake")
				? "Error: Unknown qdisc cake."
				: undefined,
		);

		await applier.apply({
			mode: "streaming",
			uplinks: [
				{ ifname: "wan0", mark, capBps: 4_000_000 },
				{ ifname: "wan1", mark: stableUplinkMark("cell"), capBps: 4_000_000 },
			],
		});
		expect(kernel.tree("wan0")[0]).toBe("qdisc prio ca00: root");
		expect(Object.keys(written.at(-1) ?? {})).toEqual(["wan0", "wan1"]);

		await applier.teardown();
		expect(kernel.tree("wan0")).toEqual(["qdisc fq_codel 0: root"]);
		expect(kernel.tree("wan1")).toEqual(["qdisc fq_codel 0: root"]);
	});

	test("a foreign root that appears after the owned root is deleted is left alone", async () => {
		const kernel = new FakeTcKernel({ eth0: "mq" });
		const applier = new UplinkShaperApplier({
			readQdiscs: kernel.readQdiscs,
			readFilters: kernel.readFilters,
			runTc: async (argv) => {
				await kernel.runTc(argv);
				if (argv.join(" ") === DELETE_ROOT)
					await kernel.runTc([
						"qdisc",
						"replace",
						"dev",
						"eth0",
						"root",
						"handle",
						"1:",
						"tbf",
					]);
			},
			readBacklog: async () => 0,
		});
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);
		kernel.commands.length = 0;

		await applier.teardown();
		expect(kernel.commands).toEqual([
			DELETE_ROOT,
			"qdisc replace dev eth0 root handle 1: tbf",
		]);
		expect(kernel.tree("eth0")).toEqual(["qdisc tbf 1: root"]);
		expect(applier.recordedRoots()).toEqual({});
	});

	test("a refused restore keeps the record and the next release retries it", async () => {
		const kernel = new FakeTcKernel({ eth0: "pfifo_fast" });
		const applier = applierFor(kernel);
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);
		kernel.refuse((line) =>
			line === "qdisc add dev eth0 root handle ca0f: fq_codel"
				? "Error: busy."
				: undefined,
		);

		await expect(
			applier.apply({ mode: "idle", uplinks: [] }),
		).rejects.toThrow();
		expect(kernel.tree("eth0")).toEqual(["qdisc pfifo_fast 0: root"]);
		expect(applier.recordedRoots()).toEqual({
			eth0: { kind: "fq_codel", handle: "0:" },
		});
		await expect(applier.teardown()).rejects.toThrow();
		expect(applier.recordedRoots()).toHaveProperty("eth0");

		kernel.refuse(undefined);
		await applier.teardown();
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel ca0f: root"]);
		expect(applier.recordedRoots()).toEqual({});
	});

	test("a failed read after the owned root is deleted keeps the record and never restores blind", async () => {
		const kernel = new FakeTcKernel({ eth0: "pfifo_fast" });
		let deleted = false;
		let failReads = false;
		const applier = new UplinkShaperApplier({
			readQdiscs: async (ifname) => {
				if (failReads) throw new Error("Command failed: tc: timed out");
				return await kernel.readQdiscs(ifname);
			},
			readFilters: kernel.readFilters,
			runTc: async (argv) => {
				await kernel.runTc(argv);
				if (argv.join(" ") === DELETE_ROOT && !deleted) {
					deleted = true;
					await kernel.runTc([
						"qdisc",
						"replace",
						"dev",
						"eth0",
						"root",
						"handle",
						"1:",
						"tbf",
					]);
					failReads = true;
				}
			},
			readBacklog: async () => 0,
		});
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);
		kernel.commands.length = 0;

		await expect(applier.teardown()).rejects.toMatchObject({
			reason: "qdisc_inventory_failed",
		});
		expect(kernel.tree("eth0")).toEqual(["qdisc tbf 1: root"]);
		expect(applier.recordedRoots()).toEqual({
			eth0: { kind: "fq_codel", handle: "0:" },
		});

		// Once the read works again the foreign root is seen and left alone.
		failReads = false;
		await applier.teardown();
		expect(kernel.commands).toEqual([
			DELETE_ROOT,
			"qdisc replace dev eth0 root handle 1: tbf",
		]);
		expect(kernel.tree("eth0")).toEqual(["qdisc tbf 1: root"]);
		expect(applier.recordedRoots()).toEqual({});
	});

	test("a read that fails once after the delete is retried before the restore", async () => {
		const kernel = new FakeTcKernel({ eth0: "pfifo_fast" });
		let failNext = false;
		const applier = new UplinkShaperApplier({
			readQdiscs: async (ifname) => {
				if (failNext) {
					failNext = false;
					throw new Error("Command failed: tc: timed out");
				}
				return await kernel.readQdiscs(ifname);
			},
			readFilters: kernel.readFilters,
			runTc: async (argv) => {
				await kernel.runTc(argv);
				if (argv.join(" ") === DELETE_ROOT) failNext = true;
			},
			readBacklog: async () => 0,
		});
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);

		await applier.teardown();
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel ca0f: root"]);
		expect(applier.recordedRoots()).toEqual({});
	});

	test("a device that lists no root after the delete gets the recorded root back", async () => {
		const kernel = new FakeTcKernel({ eth0: "pfifo_fast" });
		let down = false;
		const applier = new UplinkShaperApplier({
			readQdiscs: async (ifname): Promise<QdiscTree> => {
				if (down) throw new NoRootQdiscError();
				return await kernel.readQdiscs(ifname);
			},
			readFilters: kernel.readFilters,
			runTc: async (argv) => {
				await kernel.runTc(argv);
				if (argv.join(" ") === DELETE_ROOT) down = true;
			},
			readBacklog: async () => 0,
		});
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);
		kernel.commands.length = 0;

		await applier.teardown();
		expect(kernel.commands).toEqual([
			DELETE_ROOT,
			"qdisc add dev eth0 root handle ca0f: fq_codel",
		]);
		expect(applier.recordedRoots()).toEqual({});
	});

	for (const recorded of ["fq_codel", "noqueue"] as const) {
		test(`a cut-off read during release keeps the ${recorded} record until ca00: is gone`, async () => {
			const kernel = new FakeTcKernel({ eth0: "noqueue" });
			let cutOff = false;
			const applier = new UplinkShaperApplier({
				readQdiscs: async (ifname): Promise<QdiscTree> => {
					if (cutOff) {
						cutOff = false;
						return parseQdiscTree("qdisc prio ca00: roo");
					}
					return await kernel.readQdiscs(ifname);
				},
				readFilters: kernel.readFilters,
				runTc: kernel.runTc,
				readBacklog: async () => 0,
			});
			if (recorded === "fq_codel")
				await kernel.runTc([
					"qdisc",
					"replace",
					"dev",
					"eth0",
					"root",
					"fq_codel",
				]);
			await applier.apply(streaming(4_000_000));
			cutOff = true;

			await applier.teardown();
			expect(kernel.tree("eth0")[0]).not.toContain("ca00:");
			expect(applier.recordedRoots()).toEqual({});
		});

		test(`a release that misreads no root keeps the ${recorded} record while ca00: remains`, async () => {
			const kernel = new FakeTcKernel({ eth0: "noqueue" });
			let misread = false;
			const applier = new UplinkShaperApplier({
				readQdiscs: async (ifname): Promise<QdiscTree> => {
					if (misread) {
						misread = false;
						throw new NoRootQdiscError();
					}
					return await kernel.readQdiscs(ifname);
				},
				readFilters: kernel.readFilters,
				runTc: kernel.runTc,
				readBacklog: async () => 0,
			});
			if (recorded === "fq_codel")
				await kernel.runTc([
					"qdisc",
					"replace",
					"dev",
					"eth0",
					"root",
					"fq_codel",
				]);
			await applier.apply(streaming(4_000_000));
			misread = true;

			await expect(applier.teardown()).rejects.toThrow();
			expect(kernel.tree("eth0")[0]).toContain("ca00:");
			expect(applier.recordedRoots()).toHaveProperty("eth0");

			await applier.teardown();
			expect(kernel.tree("eth0")[0]).not.toContain("ca00:");
			expect(applier.recordedRoots()).toEqual({});
		});
	}

	test("a foreign root that appears just before the restore makes the kernel refuse it", async () => {
		const kernel = new FakeTcKernel({ eth0: "pfifo_fast" });
		let raced = false;
		const applier = new UplinkShaperApplier({
			readQdiscs: kernel.readQdiscs,
			readFilters: kernel.readFilters,
			runTc: async (argv) => {
				if (
					/^qdisc (add|replace) dev eth0 root (handle ca0f: )?fq_codel$/.test(
						argv.join(" "),
					) &&
					!raced
				) {
					raced = true;
					await kernel.runTc([
						"qdisc",
						"replace",
						"dev",
						"eth0",
						"root",
						"handle",
						"1:",
						"tbf",
					]);
				}
				await kernel.runTc(argv);
			},
			readBacklog: async () => 0,
		});
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);

		await expect(applier.teardown()).rejects.toThrow(
			"NLM_F_REPLACE needed to override",
		);
		expect(kernel.tree("eth0")).toEqual(["qdisc tbf 1: root"]);
		expect(applier.recordedRoots()).toHaveProperty("eth0");

		kernel.commands.length = 0;
		await applier.teardown();
		expect(kernel.commands).toEqual([]);
		expect(kernel.tree("eth0")).toEqual(["qdisc tbf 1: root"]);
		expect(applier.recordedRoots()).toEqual({});
	});

	test("a CAKE refusal keeps the recorded root through the HTB fallback and teardown", async () => {
		const kernel = new FakeTcKernel({ eth0: "pfifo_fast" });
		const written: Record<string, unknown>[] = [];
		const applier = new UplinkShaperApplier({
			readQdiscs: kernel.readQdiscs,
			readFilters: kernel.readFilters,
			runTc: kernel.runTc,
			readBacklog: async () => 0,
			writeRecordedRoots: async (roots) => {
				written.push(roots);
			},
		});
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);
		kernel.refuse((line) =>
			line.startsWith("qdisc replace dev eth0 parent ca00:2 handle ca20: cake")
				? "Error: Unknown qdisc cake."
				: undefined,
		);

		await expect(applier.apply(streaming(4_000_000))).resolves.toBe(
			"htb-fq_codel",
		);
		expect(kernel.tree("eth0")).toEqual(HTB_TREE);
		const record = { eth0: { kind: "fq_codel", handle: "0:" } };
		expect(applier.recordedRoots()).toEqual(record);
		expect(written).toEqual([record]);

		await applier.teardown();
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel ca0f: root"]);
	});

	test("a failed streaming apply and the next tick keep the recorded root", async () => {
		const kernel = new FakeTcKernel({ eth0: "pfifo_fast" });
		const applier = applierFor(kernel);
		await kernel.runTc(["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]);
		await applier.apply(idle);
		kernel.refuse((line) =>
			line.startsWith("filter ") ? "Error: fw refused." : undefined,
		);

		await expect(applier.apply(streaming(4_000_000))).rejects.toMatchObject({
			reason: "tc_apply_failed",
		});
		expect(kernel.tree("eth0")).toEqual(["qdisc pfifo_fast 0: root"]);
		await expect(applier.apply(streaming(4_000_000))).rejects.toThrow();
		expect(applier.recordedRoots()).toEqual({
			eth0: { kind: "fq_codel", handle: "0:" },
		});

		kernel.refuse(undefined);
		await applier.teardown();
		expect(kernel.tree("eth0")).toEqual(["qdisc fq_codel ca0f: root"]);
	});
});
