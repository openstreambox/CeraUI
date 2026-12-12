import { afterEach, expect, mock, test } from "bun:test";
import {
	type GatewayElectionDeps,
	updateGw,
} from "../modules/network/gateways.ts";
import {
	NETIF_ERR_SHAREDLAN,
	type NetworkInterface,
} from "../modules/network/network-interfaces.ts";
import { deriveVerdict } from "../modules/system/apt-reachability.ts";

afterEach(() => mock.restore());

const uplink = (ip: string): NetworkInterface => ({
	ip,
	tp: 0,
	txb: 0,
	rxb: 0,
	enabled: true,
	error: 0,
});

/*
  The election admits the elected uplink once, on the roster, at the first route
  write. The check the route transaction carries afterwards is the netdev and
  address alone: a later eligibility or probe-exclusion change must not make the
  FIB readback abort and the rollback skip the route it inserted.
*/
test.each(["eligibility", "shared-LAN role"] as const)(
	"a %s change during route application keeps the admitted netdev current",
	async (change) => {
		const netif: Record<string, NetworkInterface> = {
			"uplink-b": uplink("198.51.100.2"),
		};
		let eligible = true;
		const checks: boolean[] = [];
		const deps: GatewayElectionDeps = {
			canRouteClients: async () => true,
			resolve: async () => ({ addrs: ["203.0.113.10"], fromCache: true }),
			validateDns: () => {},
			checkConnectivity: async () => false,
			interfaces: () => netif,
			eligible: () => eligible,
			defaultInterface: async () => undefined,
			installRoute: async (_ifname, _family, admit, current) => {
				checks.push(admit?.() !== false, current());
				if (change === "eligibility") eligible = false;
				else netif["uplink-b"].error |= NETIF_ERR_SHAREDLAN;
				// The transaction's later steps (FIB readback, rollback) see this check.
				checks.push(current());
			},
			probes: {
				probeRepository: async () =>
					deriveVerdict([
						{
							origin: {
								url: "https://packages.example.test",
								host: "packages.example.test",
								scheme: "https",
								probeUrl: "https://packages.example.test/",
							},
							ipv4: "ok",
							ipv6: "no_route",
						},
					]),
				probeViaDevice: async () => true,
				probeViaSourceIp: async () => true,
			},
		};
		await updateGw(deps);
		expect(checks).toEqual([true, true, true]);
	},
);
