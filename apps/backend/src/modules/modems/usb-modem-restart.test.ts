import {
	afterEach,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test";

import { logger } from "../../helpers/logger.ts";
import {
	claimUsbRestart,
	defaultUsbRestartDeps,
	modemRestartingSince,
	resetUsbModemRestartForTest,
	resolveUsbRestartTarget,
	restartUsbModem,
	USB_RESTART_BOUND_MS,
	USB_RESTART_COOLDOWN_MS,
	type UsbRestartDeps,
	usbRestartAdmission,
} from "./usb-modem-restart.ts";

const ROOT = "/fixture";
const USB = `${ROOT}/sys/devices/platform/usb4/4-1/4-1.2`;
const IFACE = `${USB}/4-1.2:1.0`;

type Device = {
	id: string;
	bus?: string;
	dev?: string;
	authorized?: string;
	config?: string;
};

/** A sysfs with one FM350 (`0e8d:7127`) whose RNDIS netdev is `enx0a`. */
function sysfs(
	devices: Record<string, Device> = { [USB]: { id: "0e8d:7127" } },
	failWrites: Record<string, number> = {},
	failCode = "EACCES",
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
			for (const [dir, d] of Object.entries(devices)) {
				const [vid, pid] = d.id.split(":");
				if (path === `${dir}/idVendor`) return `${vid}\n`;
				if (path === `${dir}/idProduct`) return `${pid}\n`;
				if (path === `${dir}/busnum`) return `${d.bus ?? "4"}\n`;
				if (path === `${dir}/devnum`) return `${d.dev ?? "3"}\n`;
				if (path === `${dir}/authorized`) return `${d.authorized ?? "0"}\n`;
				if (path === `${dir}/bConfigurationValue`) return d.config ?? "";
			}
			throw new Error("ENOENT");
		},
		writeFile: async (path, data) => {
			const left = failWrites[data] ?? 0;
			if (left > 0) {
				failWrites[data] = left - 1;
				throw Object.assign(new Error(failCode), { code: failCode });
			}
			writes.push([path, data]);
		},
		sleep: async () => {},
		now: () => clock,
	};
	return {
		deps,
		writes,
		devices,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

const TARGET = {
	stableKey: "key-a",
	ifname: "enx0a",
	usbDir: USB,
	vidPid: "0e8d:7127",
	device: "4:3",
};

afterEach(() => {
	resetUsbModemRestartForTest();
	setSystemTime();
});

describe("resolving the USB device behind a modem's data interface", () => {
	test("walks up from the interface to the device that carries the USB id", async () => {
		const { deps } = sysfs();
		expect(await resolveUsbRestartTarget("enx0a", "key-a", deps)).toEqual(
			TARGET,
		);
	});

	test("refuses a device whose USB id has no measured restart", async () => {
		const { deps } = sysfs({ [USB]: { id: "2c7c:0801" } });
		expect(
			await resolveUsbRestartTarget("enx0a", "key-a", deps),
		).toBeUndefined();
	});

	test("refuses without a stable key or with an unsafe interface name", async () => {
		const { deps } = sysfs();
		for (const [ifname, key] of [
			["enx0a", undefined],
			["../x", "key-a"],
			["..", "key-a"],
			[".", "key-a"],
		] as const) {
			expect(await resolveUsbRestartTarget(ifname, key, deps)).toBeUndefined();
		}
	});
});

describe("restarting it", () => {
	test("takes the authorisation away and gives it back", async () => {
		const { deps, writes } = sysfs();
		expect(await restartUsbModem(TARGET, "not-responding", deps)).toEqual({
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
		for (const changed of [
			{ id: "2c7c:0801" },
			// Same model, re-enumerated: a new device number.
			{ id: "0e8d:7127", dev: "9" },
		]) {
			const { deps, writes } = sysfs({ [USB]: changed });
			expect(await restartUsbModem(TARGET, "not-responding", deps)).toEqual({
				kind: "refused",
				why: "changed",
			});
			expect(writes).toEqual([]);
		}
	});

	test("asks the caller's guard right before the write, and stops on no", async () => {
		const { deps, writes } = sysfs();
		expect(
			await restartUsbModem(TARGET, "not-responding", deps, () => false),
		).toEqual({ kind: "refused", why: "guard" });
		expect(writes).toEqual([]);
	});

	test("refuses a second restart of the same modem inside the cooldown", async () => {
		const { deps, writes, advance } = sysfs();
		await restartUsbModem(TARGET, "network-type", deps);
		advance(USB_RESTART_COOLDOWN_MS - 1);
		expect(await restartUsbModem(TARGET, "network-type", deps)).toEqual({
			kind: "refused",
			why: "cooldown",
		});
		advance(1);
		expect((await restartUsbModem(TARGET, "network-type", deps)).kind).toBe(
			"dispatched",
		);
		expect(writes).toHaveLength(4);
	});

	test("gives the authorisation back even when taking it away failed, and never retries taking it", async () => {
		// A failed take-away may mean the device just left; a retry could hit the
		// next device at the same path.
		const failWrites = { "0": 2 };
		const { deps, writes } = sysfs(undefined, failWrites);
		expect(await restartUsbModem(TARGET, "not-responding", deps)).toEqual({
			kind: "failed",
		});
		expect(failWrites["0"]).toBe(1);
		expect(writes).toEqual([[`${USB}/authorized`, "1"]]);
	});

	test("retries giving it back once, and reports a failure when that fails too", async () => {
		const retried = sysfs(undefined, { "1": 1 });
		expect(
			await restartUsbModem(TARGET, "not-responding", retried.deps),
		).toEqual({ kind: "dispatched" });
		expect(retried.writes.at(-1)).toEqual([`${USB}/authorized`, "1"]);
		resetUsbModemRestartForTest();

		const stuck = sysfs(undefined, { "1": 2 });
		expect(await restartUsbModem(TARGET, "not-responding", stuck.deps)).toEqual(
			{ kind: "failed" },
		);
	});
});

describe("a give-back the module did not answer", () => {
	// The measured FM350 restart: the kernel authorises the device, its
	// configuration times out, the module reboots itself.
	const unconfigured = { id: "0e8d:7127", authorized: "1", config: "" };

	test("is the expected restart when the device is authorised and unconfigured", async () => {
		const errors = spyOn(logger, "error");
		try {
			const { deps, writes } = sysfs(
				{ [USB]: unconfigured },
				{ "1": 1 },
				"ETIMEDOUT",
			);
			expect(await restartUsbModem(TARGET, "attach-apn", deps)).toEqual({
				kind: "dispatched",
			});
			expect(writes).toEqual([[`${USB}/authorized`, "0"]]);
			expect(errors).not.toHaveBeenCalled();
		} finally {
			errors.mockRestore();
		}
	});

	for (const [name, device, code] of [
		["another error", unconfigured, "EACCES"],
		["still deauthorised", { ...unconfigured, authorized: "0" }, "ETIMEDOUT"],
		["already configured", { ...unconfigured, config: "1\n" }, "ETIMEDOUT"],
	] as const) {
		test(`${name}: stays an error and is written again`, async () => {
			const errors = spyOn(logger, "error");
			try {
				const { deps, writes } = sysfs({ [USB]: device }, { "1": 1 }, code);
				expect(await restartUsbModem(TARGET, "attach-apn", deps)).toEqual({
					kind: "dispatched",
				});
				expect(writes.at(-1)).toEqual([`${USB}/authorized`, "1"]);
				expect(errors).toHaveBeenCalledTimes(1);
			} finally {
				errors.mockRestore();
			}
		});
	}

	/** Another FM350 stands at the path once `name` was read there. */
	const replacedAfterRead = (name: string, code = "ETIMEDOUT") => {
		const devices: Record<string, Device> = { [USB]: { ...unconfigured } };
		const failWrites = { "1": 2 };
		const { deps, writes } = sysfs(devices, failWrites, code);
		let gaveBack = false;
		return {
			writes,
			failWrites,
			deps: {
				...deps,
				writeFile: async (path: string, data: string) => {
					gaveBack = data === "1";
					await deps.writeFile(path, data);
				},
				readFile: async (path: string) => {
					const text = await deps.readFile(path);
					if (gaveBack && path === `${USB}/${name}`)
						devices[USB] = { ...unconfigured, dev: "9" };
					return text;
				},
			},
		};
	};

	test.each(["devnum", "authorized", "bConfigurationValue"])(
		"a device replaced after %s was read is no proof and is not written to",
		async (name) => {
			const h = replacedAfterRead(name);
			expect(await restartUsbModem(TARGET, "attach-apn", h.deps)).toEqual({
				kind: "failed",
			});
			expect(h.failWrites["1"]).toBe(1);
			expect(h.writes).toEqual([[`${USB}/authorized`, "0"]]);
		},
	);

	test("a device seen replaced is not written to when the next look fails", async () => {
		const h = replacedAfterRead("bConfigurationValue");
		let waited = false;
		const deps = {
			...h.deps,
			sleep: async (ms: number) => {
				if (ms === 1_000) waited = true;
			},
			readFile: async (path: string) => {
				if (waited) throw new Error("EIO");
				return h.deps.readFile(path);
			},
		};
		expect(await restartUsbModem(TARGET, "attach-apn", deps)).toEqual({
			kind: "failed",
		});
		expect(h.failWrites["1"]).toBe(1);
		expect(h.writes).toEqual([[`${USB}/authorized`, "0"]]);
	});

	test("a device replaced before the second give-back is not written to, whatever the error", async () => {
		const errors = spyOn(logger, "error");
		try {
			const devices: Record<string, Device> = { [USB]: { id: "0e8d:7127" } };
			const failWrites = { "1": 1 };
			const { deps, writes } = sysfs(devices, failWrites);
			const swapped = {
				...deps,
				sleep: async (ms: number) => {
					if (ms === 1_000) devices[USB] = { ...unconfigured, dev: "9" };
				},
			};
			expect(await restartUsbModem(TARGET, "attach-apn", swapped)).toEqual({
				kind: "failed",
			});
			expect(writes).toEqual([[`${USB}/authorized`, "0"]]);
			// The failed write alone: nothing says the modem was left deauthorised.
			expect(errors).toHaveBeenCalledTimes(1);
		} finally {
			errors.mockRestore();
		}
	});

	test("a device that no longer reads is still given its authorisation back", async () => {
		const devices: Record<string, Device> = { [USB]: { ...unconfigured } };
		const { deps, writes } = sysfs(devices, { "1": 1 }, "ETIMEDOUT");
		const unreadable = {
			...deps,
			readFile: async (path: string) => {
				if (writes.length > 0) throw new Error("EIO");
				return deps.readFile(path);
			},
		};
		expect(await restartUsbModem(TARGET, "attach-apn", unreadable)).toEqual({
			kind: "dispatched",
		});
		expect(writes.at(-1)).toEqual([`${USB}/authorized`, "1"]);
	});

	test("another device at the same path is no proof", async () => {
		const devices: Record<string, Device> = { [USB]: { ...unconfigured } };
		const { deps } = sysfs(devices, { "1": 2 }, "ETIMEDOUT");
		const sleep = deps.sleep;
		const swapped = {
			...deps,
			sleep: async (ms: number) => {
				devices[USB] = { ...unconfigured, dev: "9" };
				await sleep(ms);
			},
		};
		expect(await restartUsbModem(TARGET, "attach-apn", swapped)).toEqual({
			kind: "failed",
		});
	});
});

describe("the restart slot is held from before the write until the restart ran", () => {
	test("a second modem cannot take it while the first holds it", async () => {
		const { deps, writes } = sysfs({
			[USB]: { id: "0e8d:7127" },
			[`${ROOT}/sys/devices/b`]: { id: "0e8d:7127" },
		});
		const first = claimUsbRestart(TARGET, deps);
		expect(first.ok).toBe(true);
		const other = {
			...TARGET,
			stableKey: "key-b",
			usbDir: `${ROOT}/sys/devices/b`,
		};
		expect(usbRestartAdmission(other, deps)).toBe("busy");
		expect(await restartUsbModem(other, "not-responding", deps)).toEqual({
			kind: "refused",
			why: "busy",
		});

		if (!first.ok) throw new Error("unreachable");
		expect(await first.claim.run("network-type")).toEqual({
			kind: "dispatched",
		});
		expect(writes).toHaveLength(2);
		expect(usbRestartAdmission(other, deps)).toBe("ok");
	});

	test("an unused claim gives the slot back on release", () => {
		const { deps } = sysfs();
		const first = claimUsbRestart(TARGET, deps);
		if (!first.ok) throw new Error("unreachable");
		first.claim.release();
		expect(usbRestartAdmission(TARGET, deps)).toBe("ok");
	});
});

describe("a forward wall-clock step after a restart", () => {
	// The first NTP sync after a cold boot without a kept RTC steps the wall
	// clock forward, often by months.
	const STEP_MS = 30 * 24 * 60 * 60_000;

	test("ends neither the cooldown nor the restarting bound", async () => {
		const { deps } = sysfs();
		const clocked = { ...deps, now: defaultUsbRestartDeps.now };
		expect(await restartUsbModem(TARGET, "not-responding", clocked)).toEqual({
			kind: "dispatched",
		});
		setSystemTime(new Date(Date.now() + STEP_MS));
		expect(usbRestartAdmission(TARGET)).toBe("cooldown");
		expect(modemRestartingSince("key-a")).toBeDefined();
	});
});
