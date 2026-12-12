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
	// Every ruleset reloaded after the loss, not just the last (a rollback reloads too).
	const publishedAfterLoss: string[] = [];
	let flushes = 0;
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
							publishedAfterLoss.push(files.get(SHARE_RULESET_PATH) ?? "");
						}
						return "";
					},
				},
				mode,
				{ current, restore },
			),
		deactivateSharing: async () => {},
		flushConntrack: async () => {
			flushes += 1;
			throw new Error("test: excluded link flush refused");
		},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	await applier.apply(undefined, previous);
	displaceOnCheck = true;
	await expect(applier.apply(previous, next)).rejects.toThrow();
	// The guard refuses the reload itself: the exclusion's flush is never reached.
	expect(flushes).toBe(0);
	// No ruleset naming the vanished netdev goes live after it is gone.
	expect(
		publishedAfterLoss.filter((rules) =>
			rules.includes(`oifname "${retiring}"`),
		),
	).toEqual([]);
});

test("an exclusion reload names a renamed uplink by its current interface", async () => {
	const zone = "ethxrenzone";
	const oldName = "wlxrenold";
	const newName = "wlxrennew";
	const survivor = "ethxrensafe";
	const wifiId = "wifi-mac:00:11:22:33:44:55";
	const interfaces: Record<string, NetworkInterface> = {
		[zone]: netif("10.42.0.1"),
		[oldName]: netif("192.0.2.2"),
		[survivor]: netif("198.51.100.2"),
	};
	const read = (exclude: boolean) =>
		readReadySteeringState({
			interfaces: () => interfaces,
			health: () => [],
			wifiIdentity: (ifname) =>
				ifname === oldName || ifname === newName ? wifiId : undefined,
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
				mode: exclude ? "wired-only" : "automatic",
			}),
		});
	const published: string[] = [];
	const reset: string[] = [];
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [],
		ensureRoute: async (route) => ({ route, changed: false }),
		rollbackRoute: async () => {},
		removeRoute: async () => {},
		applyRuleset: async (rules, _mode, current) => {
			expect(current?.()).toBe(true);
			published.push(rules);
		},
		deactivateSharing: async () => {},
		flushConntrack: async () => {},
		setIpForwarding: async () => {},
		publishFlowsReset: ({ iface }) => {
			reset.push(iface);
		},
	});
	const previous = await read(false);
	await applier.apply(undefined, previous);
	// The radio comes back under a new name: same Wi-Fi identity, table and mark.
	interfaces[newName] = interfaces[oldName] as NetworkInterface;
	delete interfaces[oldName];
	const next = await read(true);
	expect(isDesiredSteeringStateCurrent(previous)).toBe(false);
	expect(next.uplinks.map(({ ifname }) => ifname)).toEqual([survivor]);
	expect(next.routes.find((r) => r.identity === wifiId)?.ifname).toBe(newName);
	const before = published.length;
	await applier.apply(previous, next);
	const reloads = published.slice(before);
	expect(reloads.some((rules) => rules.includes(`oifname "${newName}"`))).toBe(
		true,
	);
	expect(reloads.some((rules) => rules.includes(`oifname "${oldName}"`))).toBe(
		false,
	);
	expect(reset).toEqual([newName]);
});
