import { beforeEach, expect, it, vi } from "vitest";

const handlers: { message?: (t: string, d: unknown, s?: number) => void } = {};

vi.mock("$lib/rpc/client", () => ({
	rpc: {},
	rpcClient: {
		onMessage: (fn: (t: string, d: unknown, s?: number) => void) => {
			handlers.message = fn;
		},
		onConnectionChange: () => undefined,
		connect: () => undefined,
		getSocket: () => undefined,
		sendLegacy: () => undefined,
	},
}));

import {
	getNetif,
	initSubscriptions,
	resetState,
} from "$lib/rpc/subscriptions.svelte";
import { buildBond } from "$lib/stores/hud/link-status";

beforeEach(() => {
	resetState();
	initSubscriptions();
});

it("an IPv6-only link counts while the device offers it, and not after", () => {
	const bond = () =>
		buildBond(undefined, undefined, getNetif(), false, false, false);
	handlers.message?.("netif", {
		eth1: { tp: 0, enabled: false, ipv6Eligible: true },
	});
	expect(getNetif()?.eth1?.ipv6Eligible).toBe(true);
	expect(bond().links.map(({ id }) => id)).toEqual(["eth1"]);

	handlers.message?.("netif", { eth1: { tp: 0, enabled: false } });
	expect(getNetif()?.eth1?.ipv6Eligible).toBeUndefined();
	expect(bond()).toMatchObject({ links: [], unbondedCount: 1 });
});

it("keeps an IPv6 address that is switched off apart from no address", () => {
	handlers.message?.("netif", {
		wwan0: { tp: 0, enabled: false, ipv6Eligible: false },
	});
	expect(getNetif()?.wwan0?.ipv6Eligible).toBe(false);
});

it("forgets an IPv4 address the link has lost", () => {
	handlers.message?.("netif", {
		wwan0: { tp: 0, enabled: true, ip: "192.0.2.20" },
	});
	handlers.message?.("netif", {
		wwan0: { tp: 0, enabled: false, ipv6Eligible: true },
	});
	expect(getNetif()?.wwan0?.ip).toBeUndefined();
});
