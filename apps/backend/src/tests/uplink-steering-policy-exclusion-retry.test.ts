import { expect, test } from "bun:test";
import type { NetworkInterface } from "../modules/network/network-interfaces.ts";
import { applyNftablesRules } from "../modules/network/uplink-sharing.ts";
import {
	type PreparedSteeringState,
	UplinkSteeringApplier,
} from "../modules/network/uplink-steering/applier.ts";
import { SHARE_RULESET_PATH } from "../modules/network/uplink-steering/contracts.ts";
import { UplinkSteeringCoordinator } from "../modules/network/uplink-steering/coordinator.ts";
import { DEFAULT_SHARING_POLICY } from "../modules/network/uplink-steering/policy.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import { isDesiredSteeringStateCurrent } from "../modules/network/uplink-steering/state-builder.ts";
import { readReadySteeringState } from "./uplink-steering-test-fixtures.ts";

const mark = (iface: string) => stableUplinkMark(`port:${iface}`);
const selects = (rules: string, iface: string) =>
	rules.includes(
		`ct mark set (ct mark & 0x000000ff) | 0x${mark(iface).toString(16)}`,
	);

function netif(ip: string): NetworkInterface {
	return {
		ip,
		netmask: "255.255.255.0",
		tp: 0,
		txb: 0,
		rxb: 0,
		enabled: true,
		error: 0,
	} as NetworkInterface;
}

test("a policy exclusion keeps a retiring route's flow support until its transition", async () => {
	const uplink = (ifname: string) => ({
		ifname,
		identity: `port:${ifname}`,
		mark: mark(ifname),
		selectable: true,
		weight: 1,
	});
	const stay = uplink("ethpxstay");
	const exclude = uplink("ethpxout");
	const remove = uplink("wwanpxdown");
	const previous: PreparedSteeringState = {
		clientZones: [{ ifname: "ethpxzone", ipv4Cidr: "10.42.0.0/24" }],
		uplinks: [stay, exclude, remove],
		routes: [stay, exclude, remove].map(({ ifname, identity, mark }, i) => ({
			ifname,
			identity,
			mark,
			table: String(30_000 + i),
			sourceAddress: `192.0.2.${i + 1}`,
			managed: true,
		})),
	};
	// The excluded uplink keeps its route; the hard-down one loses it.
	const next = {
		...previous,
		uplinks: [stay],
		routes: previous.routes.slice(0, 2),
	};
	const published: string[] = [];
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [],
		ensureRoute: async (route) => ({ route, changed: false }),
		rollbackRoute: async () => {},
		removeRoute: async () => {},
		applyRuleset: async (value) => {
			published.push(value);
		},
		deactivateSharing: async () => {},
		flushConntrack: async (value) => {
			if (value === exclude.mark)
				throw new Error("test: excluded link flush refused");
		},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	await applier.apply(undefined, previous);
	const first = published.length;
	await expect(applier.apply(previous, next)).rejects.toThrow(
		"excluded link flush refused",
	);
	const [exclusion, rollback] = published.slice(first);
	// The live retiring uplink keeps its mark restore and NAT, unselectable.
	expect(exclusion).toContain('oifname "wwanpxdown"');
	expect(selects(exclusion ?? "", "wwanpxdown")).toBe(false);
	expect(selects(exclusion ?? "", "ethpxout")).toBe(false);
	expect(selects(exclusion ?? "", "ethpxstay")).toBe(true);
	// The failed apply restores the previous plan without the excluded uplink.
	expect(published.slice(first)).toHaveLength(2);
	expect(selects(rollback ?? "", "wwanpxdown")).toBe(true);
	expect(selects(rollback ?? "", "ethpxout")).toBe(false);
	expect(selects(rollback ?? "", "ethpxstay")).toBe(true);
});

test("a withdrawal during apply backoff keeps a policy-excluded uplink unselectable", async () => {
	const zone = "ethpxzone2";
	const excluded = "ethpxout2";
	const survivor = "ethpxstay2";
	const removed = "wwanpxgone2";
	const interfaces: Record<string, NetworkInterface> = {
		[zone]: netif("10.42.0.1"),
		[excluded]: netif("192.0.2.1"),
		[survivor]: netif("198.51.100.1"),
		[removed]: netif("203.0.113.1"),
	};
	let administrativelyDown: string[] = [];
	const read = () =>
		readReadySteeringState({
			interfaces: () => interfaces,
			health: () => [],
			wifiIdentity: () => undefined,
			physicalIdentity: (name) => `port:${name}`,
			markForIdentity: stableUplinkMark,
			isBondCandidate: () => false,
			isClientZone: (name) => name === zone,
			planRoute: async (route) => ({
				...route,
				table: String(30_000 + ((route.mark >>> 8) & 0xffff)),
				managed: true,
			}),
			policy: () => ({ ...DEFAULT_SHARING_POLICY, administrativelyDown }),
		});
	let rules = "";
	let refused = 0;
	let flushAllowed = false;
	let now = 1;
	let reread: (() => Promise<void>) | undefined;
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [],
		ensureRoute: async (route) => ({ route, changed: false }),
		rollbackRoute: async () => {},
		removeRoute: async () => {},
		applyRuleset: async (value) => {
			rules = value;
		},
		deactivateSharing: async () => {},
		flushConntrack: async (value) => {
			if (value === mark(excluded) && !flushAllowed) {
				refused++;
				throw new Error("test: excluded link flush refused");
			}
		},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	const coordinator = new UplinkSteeringCoordinator({
		readDesiredState: read,
		apply: (previous, next) => applier.apply(previous, next),
		isCurrent: isDesiredSteeringStateCurrent,
		publishAvailability: () => {},
		retryCleanup: () => applier.retryPendingCleanup(),
		retryWithdrawal: () => applier.retryPendingWithdrawal(),
		waitBeforeRetry: async () => {},
		now: () => now,
		schedule: (callback) => {
			reread = callback;
			return () => {
				reread = undefined;
			};
		},
	});
	await coordinator.requestReconcile();
	expect(selects(rules, excluded)).toBe(true);
	delete interfaces[removed];
	administrativelyDown = [excluded];
	await coordinator.requestReconcile();
	expect(refused).toBeGreaterThan(0);
	expect(selects(rules, excluded)).toBe(false);
	// The next pass withdraws the vanished modem from the old committed plan
	// before it retries; the excluded uplink must stay out of selection.
	const before = refused;
	await coordinator.requestReconcile();
	expect(refused).toBe(before);
	expect(selects(rules, excluded)).toBe(false);
	expect(selects(rules, survivor)).toBe(true);
	expect(rules).not.toContain(`oifname "${removed}"`);
	// Once the flush succeeds the scheduled retry commits the excluded state.
	expect(
		coordinator.appliedState()?.uplinks.some((u) => u.ifname === removed),
	).toBe(true);
	flushAllowed = true;
	now += 60_000;
	expect(reread).toBeDefined();
	await reread?.();
	expect(coordinator.appliedState()?.uplinks.map((u) => u.ifname)).toEqual([
		survivor,
	]);
	expect(selects(rules, excluded)).toBe(false);
	expect(selects(rules, survivor)).toBe(true);
});

test("an exclusion reload is refused once a retiring uplink vanishes", async () => {
	const zone = "ethrz";
	const excluded = "ethrexcluded";
	const survivor = "ethrsurvivor";
	const retiring = "wwanrretiring";
	const interfaces: Record<string, NetworkInterface> = {
		[zone]: netif("10.42.0.1"),
		[excluded]: netif("192.0.2.1"),
		[survivor]: netif("198.51.100.1"),
		[retiring]: netif("203.0.113.1"),
	};
	const read = (mixed: boolean) =>
		readReadySteeringState({
			interfaces: () => interfaces,
			health: () =>
				mixed
					? [
							{
								iface: retiring,
								kind: "cellular",
								state: "down",
								weight: 0,
								lastTransition: 1,
								staleAt: 10,
								probes: { successes: 0, failures: 0 },
								signals: {},
							},
						]
					: [],
			wifiIdentity: () => undefined,
			physicalIdentity: (ifname) => `port:${ifname}`,
			markForIdentity: stableUplinkMark,
			isBondCandidate: () => false,
			isClientZone: (ifname) => ifname === zone,
			planRoute: async (route) => ({
				...route,
				table: String(30_000 + ((route.mark >>> 8) & 0xffff)),
				managed: true,
			}),
			policy: () => ({
				...DEFAULT_SHARING_POLICY,
				administrativelyDown: mixed ? [excluded] : [],
			}),
		});
	const previous = await read(false);
	const next = await read(true);
	expect(next.routes.map(({ ifname }) => ifname)).toEqual([excluded, survivor]);
	let displaceOnCheck = false;
	let publishedAfterLoss: string | undefined;
	const files = new Map<string, string>();
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [],
		ensureRoute: async (route) => ({ route, changed: false }),
		rollbackRoute: async () => {},
		removeRoute: async () => {},
		applyRuleset: (rules, mode, current, restore) =>
			applyNftablesRules(
				rules,
				{
					readFile: async (path) => files.get(path),
					writeFile: async (path, value) => {
						files.set(path, value);
					},
					renameFile: async (from, to) => {
						files.set(to, files.get(from) ?? "");
					},
					removeFile: async (path) => {
						files.delete(path);
					},
					run: async (command, args) => {
						if (command === "nft" && displaceOnCheck) {
							delete interfaces[retiring];
							displaceOnCheck = false;
						}
						if (
							command === "systemctl" &&
							args[0] === "reload" &&
							!interfaces[retiring]
						) {
							publishedAfterLoss = files.get(SHARE_RULESET_PATH);
						}
						return "";
					},
				},
				mode,
				{ current, restore },
			),
		deactivateSharing: async () => {},
		flushConntrack: async () => {
			throw new Error("test: excluded link flush refused");
		},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	await applier.apply(undefined, previous);
	displaceOnCheck = true;
	await expect(applier.apply(previous, next)).rejects.toThrow();
	// No ruleset naming the vanished netdev goes live after it is gone.
	expect(publishedAfterLoss ?? "").not.toContain(`oifname "${retiring}"`);
});
