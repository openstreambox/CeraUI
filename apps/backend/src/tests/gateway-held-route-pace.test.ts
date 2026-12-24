import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import { isIP } from "node:net";
import * as time from "../helpers/time.ts";
import { GatewayRoutePreference } from "../modules/network/gateway-route-lifecycle.ts";
import {
	type GatewayElectionDeps,
	queueUpdateGw,
	UPDATE_GW_INT,
	updateGwWrapper,
} from "../modules/network/gateways.ts";
import { deriveVerdict } from "../modules/system/apt-reachability.ts";
import { DefaultRouteTable } from "./helpers/default-route-table.ts";

const TEN_MINUTES = 600_000;
const UPLINKS = ["first", "second", "third"];
const origin = {
	url: "https://packages.example.test",
	host: "packages.example.test",
	scheme: "https",
	probeUrl: "https://packages.example.test/",
} as const;

// The wrapper keeps its last run between tests, so time only moves forward.
let clock = 1_000_000;

beforeEach(() => {
	clock += TEN_MINUTES;
	spyOn(time, "getms").mockImplementation(() => clock);
});
afterEach(() => mock.restore());

/**
 * Three uplinks that NetworkManager ranks first, second, third. Real election,
 * recovery and route owner over a route table; `silent` links have no health,
 * a link behind a `page` stays a candidate and answers no check. The uplinks in
 * `dual` have IPv6 too, listed as "first6"; `plain` ones reach no repository.
 */
async function box(
	silent: string[],
	page: string[] = [],
	dual: string[] = [],
	plain: string[] = [],
) {
	const table = new DefaultRouteTable(
		UPLINKS.map(
			(name, i) =>
				`default via 192.0.2.${i + 1} dev ${name} proto dhcp metric ${700 + i}`,
		),
		dual.map((name) => {
			const i = UPLINKS.indexOf(name);
			return `default via fe80::${i + 1} dev ${name} proto ra metric ${700 + i} pref medium`;
		}),
	);
	const owner = new GatewayRoutePreference(table.runner);
	const down = new Set([...silent, ...page]);
	const asked: Record<string, number> = {};
	let looks = 0;
	const inUse = (family: 4 | 6 = 4) =>
		/ dev (\S+)/.exec(table.orderedRows(family)[0] ?? "")?.[1];
	const answers = (addr: string, name = "") =>
		!down.has(isIP(addr) === 6 ? `${name}6` : name);
	const deps: GatewayElectionDeps = {
		canRouteClients: async () => true,
		resolve: async () => ({
			addrs: ["203.0.113.10", ...(dual.length > 0 ? ["2001:db8::10"] : [])],
			fromCache: false,
		}),
		validateDns: () => {},
		checkConnectivity: async (addr) => {
			looks++;
			return answers(addr, inUse(isIP(addr) === 6 ? 6 : 4));
		},
		interfaces: () =>
			Object.fromEntries(
				UPLINKS.map((name, i) => [
					name,
					{
						ip: `198.51.100.${i + 1}`,
						tp: 0,
						txb: 0,
						rxb: 0,
						enabled: true,
						error: 0,
					},
				]),
			),
		eligible: (name) => !down.has(name) || page.includes(name),
		defaultInterface: async () => inUse(),
		installRoute: (name, family, admit, current) =>
			owner.apply(name, family, admit, current),
		releaseRoutes: (condition, admit) =>
			condition
				? owner.release(condition, admit)
				: owner.apply(undefined, 4, admit),
		probes: {
			probeRepository: async (name) => {
				asked[name] = (asked[name] ?? 0) + 1;
				return deriveVerdict([
					{
						origin,
						ipv4: down.has(name) || plain.includes(name) ? "blocked" : "ok",
						ipv6: !dual.includes(name)
							? "no_route"
							: down.has(`${name}6`)
								? "blocked"
								: "ok",
					},
				]);
			},
			probeViaDevice: async (addr, name) => answers(addr, name),
			probeViaSourceIp: async () => false,
		},
		routeRunner: table.runner,
		now: () => clock,
	};
	await updateGwWrapper(true, deps);
	const count = () => ({ asked: { ...asked }, looks });
	return {
		deps,
		down,
		inUse,
		held: (family: 4 | 6 = 4) =>
			table.orderedRows(family).some((row) => row.includes("proto 242")),
		carrier(name: string, up: boolean) {
			const row = table
				.rows()
				.find((it) => it.includes(`dev ${name} proto dhcp`));
			if (!row) throw new Error(`no route of ${name}`);
			table.routes.get(4)?.delete(row);
			table.routes
				.get(4)
				?.add(up ? row.replace(" linkdown", "") : `${row} linkdown`);
		},
		/** Runs the two-second timer and returns what the uplinks were asked. */
		async pass(ms = UPDATE_GW_INT) {
			const before = count();
			for (const end = clock + ms; clock < end; ) {
				clock += UPDATE_GW_INT;
				await updateGwWrapper(false, deps);
			}
			return {
				looks: looks - before.looks,
				asked: (name: string) => (asked[name] ?? 0) - (before.asked[name] ?? 0),
			};
		},
	};
}

describe("a preference held over a dead first uplink", () => {
	test.each([
		["silent", ["first"], []],
		["behind a page", [], ["first"]],
	])(
		"asks the repositories of the uplink in use once a minute while the first is %s",
		async (_name, silent, page) => {
			const b = await box(silent, page);
			expect([b.inUse(), b.held()]).toEqual(["second", true]);
			const { asked, looks } = await b.pass(TEN_MINUTES);
			expect(asked("second")).toBe(10);
			// The plain look at the uplink in use keeps the timer's pace.
			expect(looks).toBe(TEN_MINUTES / UPDATE_GW_INT);
			expect([b.inUse(), b.held()]).toEqual(["second", true]);
		},
		15_000,
	);

	test("still finds the way back in the same twelve seconds", async () => {
		const b = await box(["first"]);
		await b.pass(5 * 60_000 + 10_000);
		b.down.delete("first");
		await b.pass(10_000);
		expect([b.inUse(), b.held()]).toEqual(["second", true]);
		await b.pass();
		expect([b.inUse(), b.held()]).toEqual(["first", false]);
	});

	test("still finds the way back after the first uplink lost its carrier for a moment", async () => {
		const b = await box(["first"]);
		await b.pass(10_000);
		b.carrier("first", false);
		await b.pass();
		b.carrier("first", true);
		b.down.delete("first");
		await b.pass(12_000);
		expect([b.inUse(), b.held()]).toEqual(["first", false]);
	});

	test("leaves the uplink in use as soon as that one dies too", async () => {
		const b = await box(["first"]);
		await b.pass(10_000);
		b.down.add("second");
		await b.pass();
		expect([b.inUse(), b.held()]).toEqual(["third", true]);
	});

	test.each([
		["IPv4", 4, "second", ["first"], ["third"], []],
		["IPv6", 6, "second6", ["first6"], UPLINKS, UPLINKS],
	] as const)(
		"leaves the uplink in use as soon as its %s dies, though the other family answers elsewhere",
		async (_name, family, dies, page, dual, plain) => {
			const b = await box([], [...page], [...dual], [...plain]);
			await b.pass(10_000);
			expect([b.inUse(family), b.held(family)]).toEqual(["second", true]);
			b.down.add(dies);
			await b.pass();
			expect([b.inUse(family), b.held(family)]).toEqual(["third", true]);
		},
	);

	test("runs the whole election at once when an uplink changed", async () => {
		const b = await box(["first"]);
		expect((await b.pass(10_000)).asked("second")).toBe(0);
		// Within the rate limit of the last pass, so it only queues.
		queueUpdateGw();
		expect((await b.pass()).asked("second")).toBe(1);
		expect((await b.pass()).asked("second")).toBe(0);
	});

	test("gives a package check the whole election, also when it joins a repeat", async () => {
		const b = await box(["first"]);
		const before = await b.pass(10_000);
		expect(before.asked("second")).toBe(0);
		clock += UPDATE_GW_INT;
		const repeat = updateGwWrapper(false, b.deps);
		const joined = updateGwWrapper(true, b.deps);
		expect(joined).toBe(repeat);
		expect(await joined).toBe(true);
		expect(before.asked("second")).toBe(1);
		expect(await updateGwWrapper(true, b.deps)).toBe(true);
		expect(before.asked("second")).toBe(2);
	});
});

test("a box on its first uplink repeats nothing", async () => {
	const b = await box([]);
	expect([b.inUse(), b.held()]).toEqual(["first", false]);
	const { asked, looks } = await b.pass(TEN_MINUTES);
	expect([asked("first"), looks]).toEqual([0, 0]);
});
