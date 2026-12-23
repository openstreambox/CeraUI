import type { ModemList, NetifMessage } from "@ceraui/rpc/schemas";
import { flushSync } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const device = $state({
	netif: undefined as NetifMessage | undefined,
	modems: {} as ModemList,
	current: true,
});

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getNetif: () => device.netif,
	getModems: () => device.modems,
	getWifi: () => ({}),
	getSources: () => undefined,
	getStatus: () => undefined,
}));
vi.mock("$lib/rpc/status-field-order", () => ({
	statusFieldIsCurrent: () => device.current,
}));

import { getLinkNotes, goWithoutLink, initPreLive } from "./pre-live.svelte";

const up = (ip: string) => ({ tp: 0, enabled: true, ip });
let stop: () => void;

beforeEach(() => {
	stop = initPreLive();
	flushSync();
});
afterEach(() => stop());

it("names a link that went before Live was ever opened", () => {
	device.netif = { eth0: up("10.0.0.2"), wlan0: up("10.0.1.2") };
	flushSync();
	device.netif = { wlan0: up("10.0.1.2") };
	flushSync();
	const [note] = getLinkNotes();
	expect(note?.reasonKey).toBe("live.check.linkLost");

	goWithoutLink(note?.id ?? "");
	expect(getLinkNotes()).toEqual([]);
});

it("takes no modem report from before a reconnect for a current one", () => {
	device.netif = { eth0: up("10.0.0.2"), wlan0: up("10.0.1.2") };
	device.modems = { "0": { ifname: "wwan0", no_sim: true } } as never;
	flushSync();
	expect(getLinkNotes()).toHaveLength(1);
	device.current = false;
	flushSync();
	expect(getLinkNotes()).toEqual([]);
});
