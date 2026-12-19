import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { PROVISIONAL_AVAILABILITY_REASON } from "../cellular/udev-provisional-cache.ts";
import {
	LOST_MODEM_AUTO_RESTART_COOLDOWN_MS,
	LOST_MODEM_GRACE_MS,
	LOST_MODEM_REFUSED_RETRY_MS,
	type LostModemDeps,
	LostModemRows,
	NOT_RESPONDING_AVAILABILITY_REASON,
	RESTARTING_AVAILABILITY_REASON,
	realLostModemRestartDeps,
} from "./lost-modem-rows.ts";
import {
	defaultUsbRestartDeps,
	type UsbRestartTarget,
} from "./usb-modem-restart.ts";

const FM350 = { vendor: "Fibocom", model: "FM350-GL", vid_pid: "0e8d:7127" };
const DELL = { vendor: "Dell", model: "DW5821e", vid_pid: "413c:81d7" };
const KEY = "usb:4-1.2";

/**
 * Measured on an FM350-GL: ModemManager marked it invalid, its RNDIS netdev
 * stayed up with no IPv4, and the DW5821e next to it was still listed and
 * claimed.
 */
function harness(over: Partial<LostModemDeps> = {}) {
	let clock = 0;
	const restarts: UsbRestartTarget[] = [];
	const lookups: string[] = [];
	const scheduled: number[] = [];
	let broadcasts = 0;
	let lastRestart: number | undefined;
	const deps: LostModemDeps = {
		enabled: () => true,
		serviceAnswering: () => true,
		netdevs: () => ["eth0", "enx000011121314", "wwu1u4c2"],
		marker: (ifname) =>
			ifname === "enx000011121314"
				? FM350
				: ifname === "wwu1u4c2"
					? DELL
					: undefined,
		stableKey: (ifname) =>
			ifname === "enx000011121314"
				? KEY
				: ifname === "wwu1u4c2"
					? "usb:3-1.4"
					: undefined,
		hasAddress: () => false,
		heldOut: () => false,
		qualified: (vidPid) => vidPid === "0e8d:7127",
		now: () => clock,
		schedule: (_run, ms) => scheduled.push(ms),
		rebroadcast: () => {
			broadcasts++;
		},
		resolveTarget: async (ifname, stableKey) => {
			lookups.push(stableKey);
			return {
				stableKey,
				ifname,
				usbDir: "/sys/devices/x/4-1.2",
				vidPid: "0e8d:7127",
				device: "4:3",
			};
		},
		restart: async (target, guard) => {
			if (!guard()) return { kind: "refused", why: "guard" };
			restarts.push(target);
			lastRestart = clock;
			return { kind: "dispatched" };
		},
		stillLost: () => true,
		lastRestartAt: () => lastRestart,
		restartingSince: () => undefined,
		...over,
	};
	return {
		rows: new LostModemRows(deps),
		restarts,
		lookups,
		scheduled,
		broadcasts: () => broadcasts,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

const claimedDell = new Set(["usb:3-1.4"]);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const reasonOf = (rows: ReturnType<LostModemRows["read"]>) =>
	rows[0]?.additive?.availability_reason;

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
			resolveTarget: async () => undefined,
		});
		expect(reasonOf(rows.read(claimedDell))).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
		// The row has to change on its own when the grace runs out.
		expect(scheduled).toEqual([LOST_MODEM_GRACE_MS + 1_000]);
		advance(LOST_MODEM_GRACE_MS - 1);
		expect(reasonOf(rows.read(claimedDell))).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
		advance(1);
		expect(reasonOf(rows.read(claimedDell))).toBe(
			RESTARTING_AVAILABILITY_REASON,
		);
	});

	test("keeps waiting, and restarts nothing, while ModemManager is not answering", async () => {
		const { rows, advance, lookups } = harness({
			serviceAnswering: () => false,
		});
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS * 3);
		expect(reasonOf(rows.read(claimedDell))).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
		await flush();
		expect(lookups).toEqual([]);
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
		expect(reasonOf(rows.read(claimedDell))).toBe(
			NOT_RESPONDING_AVAILABILITY_REASON,
		);
		await flush();
		expect(restarts).toHaveLength(1);

		advance(LOST_MODEM_AUTO_RESTART_COOLDOWN_MS);
		rows.read(claimedDell);
		await flush();
		expect(restarts).toHaveLength(2);
	});

	test("is left alone when it came back or got an address by the time of the write", async () => {
		const { rows, advance, restarts } = harness({ stillLost: () => false });
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		rows.read(claimedDell);
		await flush();
		expect(restarts).toEqual([]);
	});

	test("reads as restarting while a restart this backend dispatched is in bound", () => {
		const { rows } = harness({ restartingSince: () => 0 });
		expect(reasonOf(rows.read(claimedDell))).toBe(
			RESTARTING_AVAILABILITY_REASON,
		);
	});

	test("is never restarted while its interface holds an address", async () => {
		const { rows, advance, lookups } = harness({ hasAddress: () => true });
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		expect(reasonOf(rows.read(claimedDell))).toBe(
			NOT_RESPONDING_AVAILABILITY_REASON,
		);
		await flush();
		expect(lookups).toEqual([]);
	});

	test("is not restarted when the device behind the interface is another one", async () => {
		const { rows, advance, restarts } = harness({
			resolveTarget: async (ifname, stableKey) => ({
				stableKey,
				ifname,
				usbDir: "/sys/devices/x/4-1.2",
				vidPid: "2c7c:0801",
				device: "4:3",
			}),
		});
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		rows.read(claimedDell);
		await flush();
		expect(restarts).toEqual([]);
	});
});

describe("a lost modem with no measured restart", () => {
	test("reads as not responding without any lookup, also on every later broadcast", async () => {
		// A lost DW5821e: no restart is qualified for it, so nothing may loop on
		// lookups and rebroadcasts.
		const { rows, advance, lookups, broadcasts } = harness();
		rows.read(new Set([KEY]));
		advance(LOST_MODEM_GRACE_MS);
		for (let i = 0; i < 5; i++) {
			expect(reasonOf(rows.read(new Set([KEY])))).toBe(
				NOT_RESPONDING_AVAILABILITY_REASON,
			);
			await flush();
		}
		expect(lookups).toEqual([]);
		expect(broadcasts()).toBe(0);
	});

	test("a lookup that found nothing is not repeated inside the cooldown", async () => {
		const { rows, advance, lookups } = harness({
			resolveTarget: async (_ifname, stableKey) => {
				lookups.push(stableKey);
				return undefined;
			},
		});
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		for (let i = 0; i < 5; i++) {
			rows.read(claimedDell);
			await flush();
		}
		expect(lookups).toEqual([KEY]);
	});
});

describe("a restart that was refused", () => {
	test("is asked again after a short wait, not the long cooldown", async () => {
		let refuse = true;
		const { rows, advance, restarts, lookups, scheduled } = harness({
			restart: async (target) => {
				if (refuse) return { kind: "refused", why: "guard" };
				restarts.push(target);
				return { kind: "dispatched" };
			},
		});
		rows.read(claimedDell);
		advance(LOST_MODEM_GRACE_MS);
		rows.read(claimedDell);
		await flush();
		expect(lookups).toHaveLength(1);
		expect(restarts).toEqual([]);
		// Something asks again on its own, even on a quiet roster: a second
		// timer beside the grace timer the row's first sighting set.
		expect(scheduled).toEqual([
			LOST_MODEM_GRACE_MS + 1_000,
			LOST_MODEM_REFUSED_RETRY_MS + 1_000,
		]);

		advance(LOST_MODEM_REFUSED_RETRY_MS - 1);
		rows.read(claimedDell);
		await flush();
		expect(lookups).toHaveLength(1);

		refuse = false;
		advance(1);
		rows.read(claimedDell);
		await flush();
		expect(restarts.map((target) => target.stableKey)).toEqual([KEY]);
	});
});

describe("an interface only a roster not yet on the wire names", () => {
	test("is listed as waiting and never restarted", async () => {
		const { rows, advance, lookups } = harness();
		const waiting = new Set(["enx000011121314"]);
		const [row] = rows.read(claimedDell, waiting, waiting);
		expect(row?.ifname).toBe("enx000011121314");
		expect(reasonOf([row] as never)).toBe(PROVISIONAL_AVAILABILITY_REASON);
		advance(LOST_MODEM_GRACE_MS * 2);
		rows.read(claimedDell, waiting, waiting);
		await flush();
		expect(lookups).toEqual([]);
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
		expect(reasonOf(rows.read(claimedDell))).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
	});
});

describe("an interface with no ID_PATH at all", () => {
	test("is still listed, so it never vanishes from both sections, and never restarted", async () => {
		const { rows, advance, lookups } = harness({ stableKey: () => undefined });
		const [row] = rows.read(new Set());
		expect(row?.ifname).toBe("enx000011121314");
		expect(row?.stableKey).toBeUndefined();
		expect(row?.allocationKey).toBe("lost:enx000011121314");
		advance(LOST_MODEM_GRACE_MS);
		rows.read(new Set());
		await flush();
		expect(lookups).toEqual([]);
	});
});

describe("a forward wall-clock step while a modem is still being probed", () => {
	afterEach(() => setSystemTime());

	test("keeps the grace on the real clock, so nothing is restarted early", async () => {
		const { rows, lookups, restarts } = harness({
			now: realLostModemRestartDeps.now,
		});
		expect(reasonOf(rows.read(claimedDell))).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
		// The first NTP sync after a cold boot without a kept RTC.
		setSystemTime(new Date(Date.now() + 30 * 24 * 60 * 60_000));
		expect(reasonOf(rows.read(claimedDell))).toBe(
			PROVISIONAL_AVAILABILITY_REASON,
		);
		await flush();
		expect(lookups).toEqual([]);
		expect(restarts).toEqual([]);
	});

	test("compares restart times on the clock they were taken on", () => {
		expect(realLostModemRestartDeps.now).toBe(defaultUsbRestartDeps.now);
	});
});
