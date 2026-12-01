import { expect, test } from "bun:test";
import type { NetworkInterface } from "../modules/network/network-interfaces.ts";
import {
	type PreparedSteeringState,
	UplinkSteeringApplier,
} from "../modules/network/uplink-steering/applier.ts";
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
		clientZones: [{ ifname: "ethpxzone", ipv4Cidr: "192.168.53.0/24" }],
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
	let rules = "";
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
			if (value === exclude.mark)
				throw new Error("test: excluded link flush refused");
		},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	await applier.apply(undefined, previous);
	await expect(applier.apply(previous, next)).rejects.toThrow(
		"excluded link flush refused",
	);
	// The live retiring uplink keeps its mark restore and NAT, unselectable.
	expect(rules).toContain('oifname "wwanpxdown"');
	expect(selects(rules, "wwanpxdown")).toBe(false);
	expect(selects(rules, "ethpxout")).toBe(false);
	expect(selects(rules, "ethpxstay")).toBe(true);
});

test("a withdrawal during apply backoff keeps a policy-excluded uplink unselectable", async () => {
	const zone = "ethpxzone2";
	const excluded = "ethpxout2";
	const survivor = "ethpxstay2";
	const removed = "wwanpxgone2";
	const interfaces: Record<string, NetworkInterface> = {
		[zone]: netif("192.168.53.1"),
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
		now: () => 1,
		schedule: () => () => {},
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
	// Once the flush succeeds the excluded state commits.
	flushAllowed = true;
	await coordinator.requestReconcile();
	expect(selects(rules, excluded)).toBe(false);
	expect(selects(rules, survivor)).toBe(true);
});
