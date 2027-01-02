import type {
	Modem,
	ModemList,
	NetifMessage,
	WifiStatus,
} from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";
import { createLinkNotes } from "./link-notes";

const NAMES: Record<string, string> = {
	eth0: "Ethernet",
	wlan0: "Venue Wi-Fi",
	wwan0: "Modem A",
	wwan1: "Modem A",
};

function modem(ifname: string, extra: Partial<Modem> = {}): Modem {
	return { ifname, name: ifname, ...extra } as Modem;
}

const up = (ip = "10.0.0.2") => ({ tp: 0, enabled: true, ip });
const UP: NetifMessage = {
	eth0: up(),
	wlan0: up("10.0.1.2"),
	wwan0: up("10.0.2.2"),
};
const MODEMS: ModemList = { "0": modem("wwan0", { stable_key: "port-1" }) };

function harness() {
	const links = createLinkNotes();
	let lastId = "";
	return {
		goWithout: () => links.forget(lastId),
		see: (
			netif: NetifMessage | undefined,
			modems: ModemList | undefined = MODEMS,
			wifi: WifiStatus | undefined = {},
		) =>
			links
				.observe({ netif, modems, wifi, label: (name) => NAMES[name] ?? name })
				.map(({ id, reasonKey, name, fix }) => {
					lastId = id;
					return [reasonKey.replace("live.check.", ""), name, fix];
				}),
	};
}

const without = (...gone: string[]): NetifMessage =>
	Object.fromEntries(Object.entries(UP).filter(([key]) => !gone.includes(key)));

describe("networks before going live", () => {
	it("is quiet while every link is ready", () => {
		expect(harness().see(UP)).toEqual([]);
	});

	it.each([
		["eth0", "Ethernet"],
		["wlan0", "Venue Wi-Fi"],
	])(
		"names %s once it is gone, and is quiet again when it returns",
		(ifname, name) => {
			const { see } = harness();
			see(UP);
			const lost = [["linkLost", name, "goWithout"]];
			expect(see(without(ifname))).toEqual(lost);
			// The port can stay listed with its address gone.
			expect(see({ ...UP, [ifname]: { tp: 0, enabled: false } })).toEqual(lost);
			expect(see(UP)).toEqual([]);
		},
	);

	it("names an unplugged modem by the name it had", () => {
		const { see } = harness();
		see(UP);
		expect(see(without("wwan0"), {})).toEqual([
			["linkLost", "Modem A", "goWithout"],
		]);
	});

	it.each([
		["the adapter", {}],
		["its network", { "0": { ifname: "wlan0", conn: "" } }],
	])(
		"names a Wi-Fi link by its network when %s is gone first",
		(_what, wifi) => {
			const links = createLinkNotes();
			const see = (netif: NetifMessage, status: object, name: string) =>
				links.observe({
					netif,
					modems: {},
					wifi: status as WifiStatus,
					label: () => name,
				});
			const joined = { "0": { ifname: "wlan0", conn: "a" } };
			const netif = { wlan0: up() };
			see(netif, {}, "Wi-Fi (12ab)");
			see(netif, joined, "Venue Wi-Fi");
			expect(see(netif, wifi, "Wi-Fi (12ab)")).toEqual([]);
			expect(see({}, wifi, "Wi-Fi (12ab)")[0]?.name).toBe("Venue Wi-Fi");
			expect(see(netif, joined, "Other Wi-Fi")).toEqual([]);
			expect(see({}, wifi, "Wi-Fi (12ab)")[0]?.name).toBe("Other Wi-Fi");
		},
	);

	it("knows a modem that returns on another interface", () => {
		const { see } = harness();
		see(UP);
		see(without("wwan0"), {});
		expect(
			see(
				{ ...without("wwan0"), wwan1: up("10.0.2.3") },
				{ "1": modem("wwan1", { stable_key: "port-1" }) },
			),
		).toEqual([]);
	});

	it("says nothing about a link that was never ready here", () => {
		const { see } = harness();
		expect(see({ eth0: up(), wlan0: { tp: 0, enabled: false } }, {})).toEqual(
			[],
		);
	});

	it("goes without a link when told to, until it was back", () => {
		const { see, goWithout } = harness();
		see(UP);
		see(without("eth0"));
		goWithout();
		expect(see(without("eth0"))).toEqual([]);
		see(UP);
		expect(see(without("eth0"))).toHaveLength(1);
	});

	it("is quiet about a link the operator switched off", () => {
		const { see } = harness();
		see(UP);
		expect(
			see({
				...UP,
				eth0: { ...up(), enabled: false },
				wwan0: { ...up("10.0.2.2"), enabled: false },
			}),
		).toEqual([]);
	});

	it("is quiet when Wi-Fi becomes the hotspot", () => {
		const { see } = harness();
		see(UP);
		const wifi = {
			"0": { ifname: "wlan0", mode: "hotspot" },
		} as unknown as WifiStatus;
		expect(
			see({ ...UP, wlan0: { tp: 0, enabled: false } }, MODEMS, wifi),
		).toEqual([]);
	});

	it.each([
		[{ no_sim: true }, "modemNoSim"],
		[{ sim_lock: { required: "sim-pin" } }, "modemSimLocked"],
		[{ sim_lock: { required: "sim-puk" } }, "modemSimLocked"],
		[{}, "modemNotConnected"],
	])("names a modem that cannot carry: %j", (extra, reason) => {
		expect(
			harness().see(without("wwan0"), {
				"0": modem("wwan0", extra as Partial<Modem>),
			}),
		).toEqual([[reason, "Modem A", "goNetwork"]]);
	});

	it("says one thing about a modem that was ready and lost its SIM", () => {
		const { see } = harness();
		see(UP);
		expect(
			see(without("wwan0"), {
				"0": modem("wwan0", { stable_key: "port-1", no_sim: true }),
			}),
		).toEqual([["modemNoSim", "Modem A", "goNetwork"]]);
	});

	it.each(["modem_no_data", "modem_carrier_page"])(
		"names a modem that keeps its address but gets no data (%s)",
		(availability_reason) => {
			const { see } = harness();
			see(UP);
			const stuck = modem("wwan0", {
				stable_key: "port-1",
				availability_reason,
				status: { connection: "connected" } as Modem["status"],
			});
			expect(see(UP, { "0": stuck })).toEqual([
				["modemNoData", "Modem A", "goNetwork"],
			]);
			// Switched off, it is not meant to carry anything.
			const off = { tp: 0, enabled: false, ip: "10.0.2.2" };
			expect(see({ ...UP, wwan0: off }, { "0": stuck })).toEqual([]);
			expect(see(UP)).toEqual([]);
		},
	);

	it("is quiet about a modem the device is restarting", () => {
		const { see } = harness();
		see(UP);
		const restarting = modem("wwan0", {
			stable_key: "port-1",
			availability_reason: "modem_restarting",
		});
		expect(see(without("wwan0"), { "0": restarting })).toEqual([]);
	});

	it("still names a modem whose interface went before its row", () => {
		const { see } = harness();
		see(UP);
		expect(see(without("wwan0"))).toEqual([
			["modemNotConnected", "Modem A", "goNetwork"],
		]);
		expect(see(without("wwan0"), {})).toEqual([
			["linkLost", "Modem A", "goWithout"],
		]);
	});

	it("tells two modems of the same name apart", () => {
		const { see } = harness();
		const a = modem("wwan0", { stable_key: "port-1" });
		const b = modem("wwan1", { stable_key: "port-2" });
		const both = { ...UP, wwan1: up("10.0.3.2") };
		const lost = [["linkLost", "Modem A", "goWithout"]];
		see(both, { "0": a, "1": b });
		expect(see({ ...both, wwan0: undefined } as never, { "1": b })).toEqual(
			lost,
		);
		// The other one takes over the interface name.
		expect(see(UP, { "2": modem("wwan0", { stable_key: "port-2" }) })).toEqual(
			lost,
		);
	});

	it("is quiet about an address conflict, and names the link once it is gone", () => {
		const { see } = harness();
		see(UP);
		expect(
			see({
				...UP,
				eth0: { ...up(), enabled: false, error: "duplicate IPv4 addr" },
			}),
		).toEqual([]);
		expect(see(without("eth0"))).toEqual([
			["linkLost", "Ethernet", "goWithout"],
		]);
	});

	it("treats a modem with only an IPv6 address like any other link", () => {
		const { see } = harness();
		const wwan0 = { tp: 0, enabled: true, ipv6: "2001:db8:5::2" };
		expect(see({ ...UP, wwan0 })).toEqual([]);
		// Something else is wrong with it, but it is connected and not gone.
		expect(see({ ...UP, wwan0: { ...wwan0, error: "other" } })).toEqual([]);
		expect(see({ ...UP, wwan0: { ...wwan0, enabled: false } })).toEqual([]);
		expect(see({ ...UP, wwan0 })).toEqual([]);
		expect(see(without("wwan0"), {})).toEqual([
			["linkLost", "Modem A", "goWithout"],
		]);
	});

	it("counts a link that has only an IPv6 address", () => {
		const { see } = harness();
		const v6 = { ...UP, eth0: { tp: 0, enabled: false, ipv6Eligible: true } };
		see(v6);
		expect(see(v6)).toEqual([]);
	});

	it("keeps what it knows while a reconnect fills in the reports", () => {
		const { see } = harness();
		see(UP);
		const links = createLinkNotes();
		const now = { netif: without("eth0"), modems: MODEMS, wifi: {} };
		const label = (name: string) => name;
		links.observe({ ...now, netif: UP, label });
		for (const missing of ["netif", "modems", "wifi"])
			expect(links.observe({ ...now, [missing]: undefined, label })).toEqual(
				[],
			);
		expect(links.observe({ ...now, label })).toHaveLength(1);
	});

	it("claims nothing while the device has not reported", () => {
		const { see } = harness();
		see(UP);
		expect(see(undefined)).toEqual([]);
		const links = createLinkNotes();
		expect(
			links.observe({
				netif: UP,
				modems: undefined,
				wifi: undefined,
				label: String,
			}),
		).toEqual([]);
	});
});
