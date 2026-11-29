import { afterEach, describe, expect, test } from "bun:test";

import {
	modemRestartingSince,
	resetUsbModemRestartForTest,
	resolveUsbRestartTarget,
	restartUsbModem,
	USB_RESTART_BOUND_MS,
	USB_RESTART_COOLDOWN_MS,
	type UsbRestartDeps,
} from "./usb-modem-restart.ts";

const ROOT = "/fixture";
const USB = `${ROOT}/sys/devices/platform/usb4/4-1/4-1.2`;
const IFACE = `${USB}/4-1.2:1.0`;

/** A sysfs with one FM350 (`0e8d:7127`) whose RNDIS netdev is `enx0a`. */
function sysfs(
	ids: Record<string, string> = { [USB]: "0e8d:7127" },
	failWrite?: string,
) {
	const writes: Array<[string, string]> = [];
	let clock = 1_000_000;
	const deps: UsbRestartDeps = {
		sysfsRoot: ROOT,
		realpath: async (path) => {
			if (path === `${ROOT}/sys/class/net/enx0a/device`) return IFACE;
			throw new Error("ENOENT");
		},
		readFile: async (path) => {
			for (const [dir, id] of Object.entries(ids)) {
				const [vid, pid] = id.split(":");
				if (path === `${dir}/idVendor`) return `${vid}\n`;
				if (path === `${dir}/idProduct`) return `${pid}\n`;
			}
			throw new Error("ENOENT");
		},
		writeFile: async (path, data) => {
			if (data === failWrite) throw new Error("EACCES");
			writes.push([path, data]);
		},
		sleep: async () => {},
		now: () => clock,
	};
	return {
		deps,
		writes,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

afterEach(() => resetUsbModemRestartForTest());

describe("resolving the USB device behind a modem's data interface", () => {
	test("walks up from the interface to the device that carries the USB id", async () => {
		const { deps } = sysfs();
		expect(await resolveUsbRestartTarget("enx0a", "key-a", deps)).toEqual({
			stableKey: "key-a",
			ifname: "enx0a",
			usbDir: USB,
			vidPid: "0e8d:7127",
		});
	});

	test("refuses a device whose USB id has no measured restart", async () => {
		const { deps } = sysfs({ [USB]: "2c7c:0801" });
		expect(
			await resolveUsbRestartTarget("enx0a", "key-a", deps),
		).toBeUndefined();
	});

	test("refuses without a stable key or with an unsafe interface name", async () => {
		const { deps } = sysfs();
		expect(
			await resolveUsbRestartTarget("enx0a", undefined, deps),
		).toBeUndefined();
		expect(
			await resolveUsbRestartTarget("../x", "key-a", deps),
		).toBeUndefined();
	});
});

describe("restarting it", () => {
	const target = {
		stableKey: "key-a",
		ifname: "enx0a",
		usbDir: USB,
		vidPid: "0e8d:7127",
	};

	test("takes the authorisation away and gives it back", async () => {
		const { deps, writes } = sysfs();
		expect(await restartUsbModem(target, "not-responding", deps)).toEqual({
			kind: "dispatched",
		});
		expect(writes).toEqual([
			[`${USB}/authorized`, "0"],
			[`${USB}/authorized`, "1"],
		]);
		expect(modemRestartingSince("key-a", 1_000_000 + 60_000)).toBe(1_000_000);
		expect(
			modemRestartingSince("key-a", 1_000_000 + USB_RESTART_BOUND_MS),
		).toBeUndefined();
	});

	test("never touches a device that changed under the request", async () => {
		const { deps, writes } = sysfs({ [USB]: "2c7c:0801" });
		expect(await restartUsbModem(target, "not-responding", deps)).toEqual({
			kind: "refused",
			why: "changed",
		});
		expect(writes).toEqual([]);
	});

	test("refuses a second restart of the same modem inside the cooldown", async () => {
		const { deps, writes, advance } = sysfs();
		await restartUsbModem(target, "network-type", deps);
		advance(USB_RESTART_COOLDOWN_MS - 1);
		expect(await restartUsbModem(target, "network-type", deps)).toEqual({
			kind: "refused",
			why: "cooldown",
		});
		advance(1);
		expect((await restartUsbModem(target, "network-type", deps)).kind).toBe(
			"dispatched",
		);
		expect(writes).toHaveLength(4);
	});

	test("gives the authorisation back even when taking it away failed", async () => {
		const { deps, writes } = sysfs(undefined, "0");
		expect(await restartUsbModem(target, "not-responding", deps)).toEqual({
			kind: "failed",
		});
		expect(writes).toEqual([[`${USB}/authorized`, "1"]]);
	});
});
