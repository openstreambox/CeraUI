// The real health rounds, election and route owner, on a fake kernel table.
// Only the clock and what each link answers are given.
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import * as time from "../helpers/time.ts";
import { GatewayRoutePreference } from "../modules/network/gateway-route-lifecycle.ts";
import {
	electOnUplinkHealthChange,
	type GatewayElectionDeps,
	UPDATE_GW_INT,
	updateGwWrapper,
} from "../modules/network/gateways.ts";
import {
	isUplinkClientSteeringEligible,
	setUplinkHealthEngineForTest,
	UPLINK_HEALTH_CONFIG,
	UplinkHealthRuntime,
} from "../modules/network/uplink-health/index.ts";
import { deriveVerdict } from "../modules/system/apt-reachability.ts";
import { DefaultRouteTable } from "./helpers/default-route-table.ts";

const ROUND = UPLINK_HEALTH_CONFIG.probeRoundCadenceMs;
const TEN_MINUTES = 600_000;

// NetworkManager's own order: first, second, third.
const ROWS = {
	first: "default via 192.0.2.1 dev first proto dhcp metric 700",
	second: "default via 198.51.100.1 dev second proto dhcp metric 701",
	third: "default via 203.0.113.1 dev third proto dhcp metric 702",
};
const ADDRESSES = {
	first: "192.0.2.2",
	second: "198.51.100.2",
	third: "203.0.113.2",
};
const OUTCOMES = {
	internet: "success",
	congested: "passive_degraded",
	page: "captive_portal",
	silence: "failure",
	// The repository still answers over these two, only the check does not.
	intercepted: "captive_portal",
	fading: "failure",
} as const;
type Link = keyof typeof ROWS;
type Answer = keyof typeof OUTCOMES;

// Never set back: the rate limit of the election outlives a test.
let clock = 1_000_000;
let stop = () => {};

afterEach(() => {
	stop();
	setUplinkHealthEngineForTest(null);
	mock.restore();
});

async function box(
	names: readonly Link[] = ["first", "second"],
	start: Partial<Record<Link, Answer>> = {},
) {
	spyOn(time, "getms").mockImplementation(() => clock);
	setUplinkHealthEngineForTest(null);
	const table = new DefaultRouteTable(names.map((name) => ROWS[name]));
	const owner = new GatewayRoutePreference(table.runner);
	const answers = new Map<string, Answer>(
		names.map((name) => [name, start[name] ?? "internet"]),
	);
	const works = (name = "") =>
		["internet", "congested"].includes(answers.get(name) ?? "");
	const servesRepository = (name: string) =>
		works(name) || ["intercepted", "fading"].includes(answers.get(name) ?? "");
	/** Repository requests over each link. */
	const asked = new Map<string, number>();
	const holder = () => / dev (\S+)/.exec(table.orderedRows()[0] ?? "")?.[1];
	const interfaces = () =>
		Object.fromEntries(
			names.map((name) => [
				name,
				{
					ip: ADDRESSES[name],
					netmask: "255.255.255.0",
					tp: 0,
					txb: 0,
					rxb: 0,
					enabled: true,
					error: 0,
				},
			]),
		);
	let elections = 0;
	const deps: GatewayElectionDeps = {
		canRouteClients: async () => {
			elections++;
			return true;
		},
		resolve: async () => ({ addrs: ["203.0.113.10"], fromCache: false }),
		validateDns: () => {},
		checkConnectivity: async () => works(holder()),
		interfaces,
		eligible: isUplinkClientSteeringEligible,
		defaultInterface: async () => holder(),
		installRoute: (name, family, admit, current) =>
			owner.apply(name, family, admit, current),
		releaseRoutes: (condition, admit) =>
			condition
				? owner.release(condition, admit)
				: owner.apply(undefined, 4, admit),
		probes: {
			probeRepository: async (name) => {
				asked.set(name, (asked.get(name) ?? 0) + 1);
				return deriveVerdict([
					{
						origin: {
							url: "https://packages.example.test",
							host: "packages.example.test",
							scheme: "https",
							probeUrl: "https://packages.example.test/dists/stable/InRelease",
						},
						ipv4: servesRepository(name) ? "ok" : "blocked",
						ipv6: "no_route",
					},
				]);
			},
			probeViaDevice: async (_address, name) => works(name),
			probeViaSourceIp: async () => false,
		},
		routeRunner: table.runner,
		now: () => clock,
	};
	const health = new UplinkHealthRuntime({
		now: () => clock,
		interfaces,
		streaming: () => false,
		telemetry: () => null,
		resolveTarget: async () => "203.0.113.10",
		probe: async (name) => OUTCOMES[answers.get(name) ?? "silence"],
		publish: () => {},
	});
	stop = electOnUplinkHealthChange(deps);
	/** Lets both timers run and counts the elections that started. */
	const run = async (ms: number) => {
		const before = elections;
		for (const end = clock + ms; clock < end; ) {
			clock += 1_000;
			if (clock % ROUND === 0) await health.tick();
			if (clock % UPDATE_GW_INT === 0) await updateGwWrapper(false, deps);
			await new Promise((resolve) => setImmediate(resolve));
		}
		return elections - before;
	};
	clock += UPDATE_GW_INT;
	await updateGwWrapper(true, deps);
	await run(60_000);
	expect(holder()).toBe("first");
	return { answers, asked, holder, rows: () => table.orderedRows(), run };
}

describe("a link loses its Internet while its interface stays as it was", () => {
	for (const [how, answer, rounds] of [
		["falls silent", "silence", UPLINK_HEALTH_CONFIG.failedRoundsDown],
		["answers with a page", "page", 1],
	] as const) {
		test(`the first link ${how}: the default route moves, and goes back later`, async () => {
			const { answers, holder, rows, run } = await box();
			answers.set("first", answer);
			await run(rounds * ROUND + UPDATE_GW_INT);
			expect(holder()).toBe("second");

			answers.set("first", "internet");
			await run(60_000);
			expect(rows()).toEqual([ROWS.first, ROWS.second]);
			expect(await run(TEN_MINUTES)).toBe(0);
		});
	}

	for (const [what, before] of [
		["a page at the check address alone", ["intercepted"]],
		["one failed check while congested", ["congested", "fading"]],
	] as const) {
		test(`the first link falls silent after ${what}: the default route moves`, async () => {
			const { answers, holder, run } = await box();
			for (const answer of before) {
				answers.set("first", answer);
				await run(ROUND);
			}
			expect(holder()).toBe("first");
			answers.set("first", "silence");
			await run(UPLINK_HEALTH_CONFIG.failedRoundsDown * ROUND + UPDATE_GW_INT);
			expect(holder()).toBe("second");
		});
	}

	test("the other link was always congested: the default route moves to it", async () => {
		const { answers, holder, run } = await box(["first", "second"], {
			second: "congested",
		});
		answers.set("first", "page");
		await run(ROUND + UPDATE_GW_INT);
		expect(holder()).toBe("second");
	});

	test("no link works: no election until one comes back", async () => {
		const { answers, holder, run } = await box();
		answers.set("first", "silence").set("second", "silence");
		expect(await run(TEN_MINUTES)).toBe(0);
		answers.set("second", "internet");
		await run(UPLINK_HEALTH_CONFIG.successfulRoundsUp * ROUND + UPDATE_GW_INT);
		expect(holder()).toBe("second");
	});

	test("the only link: just its return starts one", async () => {
		const { answers, run } = await box(["first"]);
		answers.set("first", "silence");
		expect(await run(TEN_MINUTES)).toBe(0);
		// One answered round is no return yet.
		answers.set("first", "internet");
		expect(await run(ROUND)).toBe(0);
		answers.set("first", "silence");
		expect(await run(TEN_MINUTES)).toBe(0);
		answers.set("first", "internet");
		expect(await run(TEN_MINUTES)).toBe(1);
	});
});

test("links that keep working start no election, congested or not", async () => {
	const { answers, run } = await box();
	expect(await run(TEN_MINUTES)).toBe(0);
	for (const [answer, ms] of [
		["congested", 60_000],
		["internet", 60_000],
		["congested", 60_000],
		// One round short of a loss.
		["fading", (UPLINK_HEALTH_CONFIG.failedRoundsDown - 1) * ROUND],
		["congested", 60_000],
	] as const) {
		answers.set("first", answer);
		expect(await run(ms)).toBe(0);
	}
});

test("a link whose checks keep changing starts no election each time", async () => {
	const { answers, asked, holder, run } = await box([
		"first",
		"second",
		"third",
	]);
	answers.set("first", "silence").set("third", "page");
	await run(60_000);
	expect(holder()).toBe("second");
	const before = asked.get("second") ?? 0;
	for (const end = clock + TEN_MINUTES; clock < end; )
		for (const answer of ["internet", "silence", "page"] as const) {
			answers.set("third", answer);
			await run(ROUND);
		}
	// The held route's own pace, once a minute.
	expect((asked.get("second") ?? 0) - before).toBeLessThanOrEqual(11);
});

test("main starts it beside the timer, before the first health round", async () => {
	const main = await Bun.file(new URL("../main.ts", import.meta.url)).text();
	const timer = main.indexOf("setInterval(updateGwWrapper, UPDATE_GW_INT)");
	const trigger = main.indexOf("electOnUplinkHealthChange()");
	expect(timer).toBeGreaterThan(-1);
	expect(trigger).toBeGreaterThan(timer);
	expect(trigger).toBeLessThan(main.indexOf("initUplinkHealth()"));
});
