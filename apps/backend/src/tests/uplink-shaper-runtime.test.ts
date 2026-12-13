import { afterEach, describe, expect, test } from "bun:test";
import {
	NoRootQdiscError,
	ShaperUnavailableError,
} from "../modules/network/uplink-shaper/contracts.ts";
import { UplinkShaperFailureReporter } from "../modules/network/uplink-shaper/failure-report.ts";
import {
	getUplinkShaperStatus,
	publishShaperAvailable,
	publishShaperUnavailable,
	resetUplinkShaperStatusForTest,
} from "../modules/network/uplink-shaper/status.ts";
import {
	parseBacklogBytes,
	parseRootQdisc,
} from "../modules/network/uplink-shaper/tc-runtime.ts";
import { runShaperTick } from "../modules/network/uplink-shaper/tick.ts";
import { buildInitialStatus } from "../rpc/procedures/status.procedure.ts";

afterEach(resetUplinkShaperStatusForTest);

describe("uplink shaper runtime boundaries", () => {
	test("parses root ownership and client backlog from tc output", () => {
		expect(parseRootQdisc("qdisc prio ca00: root refcnt 2 bands 2\n")).toEqual({
			kind: "prio",
			handle: "ca00:",
		});
		expect(parseBacklogBytes(" backlog 32Kb 7p requeues 0\n")).toBe(32_000);
	});

	test("only a well-formed listing without a root counts as no root", () => {
		const noRoot = (output: string) => {
			try {
				parseRootQdisc(output);
			} catch (error) {
				return error instanceof NoRootQdiscError;
			}
			throw new Error("parsed a root");
		};
		expect(noRoot("")).toBe(true);
		expect(noRoot("\n")).toBe(true);
		expect(
			noRoot("qdisc ingress ffff: parent ffff:fff1 ----------------\n"),
		).toBe(true);
		// A cut-off or otherwise unrecognized listing is a failed read.
		expect(noRoot("qdisc prio ca00: roo")).toBe(false);
		expect(noRoot("qdisc fq_codel ca10: parent ca00:1 limit 10240p\n")).toBe(
			false,
		);
		expect(noRoot("Error: Cannot find device\n")).toBe(false);
	});

	test("wire reports the active fallback algorithm and hydrates it", () => {
		publishShaperAvailable("streaming", "htb-fq_codel");
		expect(getUplinkShaperStatus()).toEqual({
			state: "available",
			mode: "streaming",
			algorithm: "htb-fq_codel",
		});
		expect(buildInitialStatus().uplinkShaper).toEqual(getUplinkShaperStatus());
	});

	test("tc failure reports honest priority degradation while sharing remains independent", () => {
		publishShaperUnavailable(
			new ShaperUnavailableError("tc_apply_failed", "tc refused"),
		);
		expect(getUplinkShaperStatus()).toEqual({
			state: "shaper_unavailable",
			reason: "tc_apply_failed",
			priorityDegraded: true,
			detail: "tc refused",
		});
	});

	test("a tick that succeeds after a failed steering read reports available again", async () => {
		const failures = new UplinkShaperFailureReporter({
			now: () => 0,
			logger: { warn: () => undefined, info: () => undefined },
		});
		const emptyIdle = { streaming: false, sharedUplinks: [], telemetry: [] };
		let applied = false;
		const tick = (readUpdate: () => Promise<typeof emptyIdle>) =>
			runShaperTick({
				readUpdate,
				update: async () => {
					// The coordinator applies only the first, pending update.
					if (applied) return;
					applied = true;
					publishShaperAvailable("idle", "cake");
				},
				failures,
				publishAvailable: () => publishShaperAvailable("idle", "cake"),
				publishUnavailable: publishShaperUnavailable,
			});

		await tick(async () => emptyIdle);
		await tick(async () => {
			throw new Error("steering read failed");
		});
		expect(getUplinkShaperStatus().state).toBe("shaper_unavailable");
		await tick(async () => emptyIdle);
		expect(getUplinkShaperStatus()).toEqual({
			state: "available",
			mode: "idle",
			algorithm: "cake",
		});
	});
});
