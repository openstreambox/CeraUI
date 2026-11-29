import { describe, expect, test } from "bun:test";

import { PROVISIONAL_AVAILABILITY_REASON } from "../cellular/udev-provisional-cache.ts";
import {
	LOST_MODEM_AUTO_RESTART_COOLDOWN_MS,
	LOST_MODEM_GRACE_MS,
	type LostModemDeps,
	LostModemRows,
	NOT_RESPONDING_AVAILABILITY_REASON,
	RESTARTING_AVAILABILITY_REASON,
} from "./lost-modem-rows.ts";
import type { UsbRestartTarget } from "./usb-modem-restart.ts";

const FM350 = { vendor: "Fibocom", model: "FM350-GL", vid_pid: "0e8d:7127" };
const KEY = "usb:4-1.2";

/**
 * Measured on an FM350-GL: ModemManager marked it invalid, its RNDIS netdev
 * stayed up with no IPv4, and the DW5821e next to it was still listed and
 * claimed.
 */
function harness(over: Partial<LostModemDeps> = {}) {
	let clock = 0;
	const restarts: UsbRestartTarget[] = [];
	const scheduled: number[] = [];
	let broadcasts = 0;
	let lastRestart: number | undefined;
	const deps: LostModemDeps = {
		enabled: () => true,
		netdevs: () => ["eth0", "enx000011121314", "wwu1u4c2"],
		marker: (ifname) =>
			ifname === "enx000011121314"
				? FM350
				: ifname === "wwu1u4c2"
					? { vendor: "Dell", model: "DW5821e", vid_pid: "413c:81d7" }
					: undefined,
		stableKey: (ifname) =>
			ifname === "enx000011121314"
				? KEY
				: ifname === "wwu1u4c2"
					? "usb:3-1.4"
					: undefined,
		hasIpv4: () => false,
		heldOut: () => false,
		now: () => clock,
		schedule: (_run, ms) => scheduled.push(ms),
		rebroadcast: () => {
			broadcasts++;
		},
		resolveTarget: async (ifname, stableKey) => ({
			stableKey,
			ifname,
			usbDir: "/sys/devices/x/4-1.2",
			vidPid: "0e8d:7127",
		}),
		restart: async (target) => {
			restarts.push(target);
			lastRestart = clock;
			return { kind: "dispatched" };
		},
		lastRestartAt: () => lastRestart,
		restartingSince: () => undefined,
		...over,
	};
	return {
		rows: new LostModemRows(deps),
		restarts,
		scheduled,
		broadcasts: () => broadcasts,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

const claimedDell = new Set(["usb:3-1.4"]);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a modem the modem service lost while its USB device stayed", () => {
	test("is a Cellular row on its own data interface, never an unclaimed Ethernet port", () => {
		const { rows } = harness();
		const [row, ...rest] = rows.read(claimedDell);
		expect(rest).toEqual([]);
		expect(row).toMatchObject({
			kind: "unmanaged",
			runtimeId: null,
			stableKey: KEY,
			ifname: "enx000011121314",
			name: "Fibocom FM350-GL",
			simVisibility: "opaque",
		});
	});

	test("waits for the modem service first, then reads as not responding", () => {
		const { rows, advance, scheduled } = harness({
			restart: async () => ({ kind: "refused", why: "cooldown" }),
			resolveTarget: async () => undefined,
		});
		expect(rows.read(claimedDell)[0]?.additive?.availability_reason).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
		// The row has to change on its own when the grace runs out.
		expect(scheduled).toEqual([LOST_MODEM_GRACE_MS + 1_000]);
		advance(LOST_MODEM_GRACE_MS - 1);
		expect(rows.read(claimedDell)[0]?.additive?.availability_reason).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
		advance(1);
		expect(rows.read(claimedDell)[0]?.additive?.availability_reason).toBe(
			RESTARTING_AVAILABILITY_REASON,
		);
	});

	test("is restarted once, and then reported as not responding if it stays lost", async () => {
		const { rows, advance, restarts, broadcasts } = harness();
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		rows.read(claimedDell);
		await flush();
		expect(restarts.map((target) => target.stableKey)).toEqual([KEY]);
		expect(broadcasts()).toBe(1);

		// Back on USB, still not described by the modem service.
		advance(LOST_MODEM_GRACE_MS);
		expect(rows.read(claimedDell)[0]?.additive?.availability_reason).toBe(
			NOT_RESPONDING_AVAILABILITY_REASON,
		);
		await flush();
		expect(restarts).toHaveLength(1);

		advance(LOST_MODEM_AUTO_RESTART_COOLDOWN_MS);
		rows.read(claimedDell);
		await flush();
		expect(restarts).toHaveLength(2);
	});

	test("reads as restarting while a restart this backend dispatched is in bound", () => {
		const { rows } = harness({ restartingSince: () => 0 });
		expect(rows.read(claimedDell)[0]?.additive?.availability_reason).toBe(
			RESTARTING_AVAILABILITY_REASON,
		);
	});

	test("is never restarted while its interface holds an IPv4", async () => {
		const { rows, advance, restarts } = harness({ hasIpv4: () => true });
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		expect(rows.read(claimedDell)[0]?.additive?.availability_reason).toBe(
			NOT_RESPONDING_AVAILABILITY_REASON,
		);
		await flush();
		expect(restarts).toEqual([]);
	});

	test("is not restarted when the device behind the interface is another one", async () => {
		const { rows, advance, restarts } = harness({
			resolveTarget: async (ifname, stableKey) => ({
				stableKey,
				ifname,
				usbDir: "/sys/devices/x/4-1.2",
				vidPid: "2c7c:0801",
			}),
		});
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		rows.read(claimedDell);
		await flush();
		expect(restarts).toEqual([]);
	});
});

describe("what is never reported as lost", () => {
	test("a modem an authoritative row claims, by key or by interface name", () => {
		const { rows } = harness();
		expect(rows.read(new Set([...claimedDell, KEY]))).toEqual([]);
		expect(rows.read(claimedDell, new Set(["enx000011121314"]))).toEqual([]);
	});

	test("a modem deliberately held out of ModemManager", () => {
		const { rows } = harness({ heldOut: (key) => key === KEY });
		expect(rows.read(claimedDell)).toEqual([]);
	});

	test("anything, while the cellular stack is not up", () => {
		const { rows } = harness({ enabled: () => false });
		expect(rows.read(claimedDell)).toEqual([]);
	});

	test("an ordinary Ethernet port", () => {
		const { rows } = harness({ netdevs: () => ["eth0", "enx00e04c680001"] });
		expect(rows.read(claimedDell)).toEqual([]);
	});

	test("the grace restarts when a modem is claimed again in between", () => {
		const { rows, advance } = harness();
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS - 10);
		rows.read(new Set([...claimedDell, KEY]));
		advance(20);
		expect(rows.read(claimedDell)[0]?.additive?.availability_reason).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
	});
});
