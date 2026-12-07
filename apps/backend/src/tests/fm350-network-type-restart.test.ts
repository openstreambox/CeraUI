/*
 * A network-type change on the FM350-GL restarts the module.
 *
 * Measured on firmware 29.18.01: `mmcli -m 0 --set-allowed-modes=4g` timed out after
 * 30 s, the FM350's AT port stopped answering, and ModemManager marked the
 * modem invalid 57 s later. The save reported a plain failure and left the
 * modem hung until somebody re-authorised its USB device by hand. Every
 * `AT+GTACT` write on this firmware did that in both measured runs; the module
 * comes back only after a restart.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
	resetDataPathCheckRequestsForTest,
	takeDataPathCheckRequests,
} from "../modules/modems/data-path-check.ts";
import {
	applyModemConfig,
	type ModemApplyDeps,
	type NetworkTypeRestartDeps,
} from "../modules/modems/modems.ts";
import {
	getModem,
	getModems,
	type Modem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	checkNetworkTypeAfterRestart,
	expectNetworkTypeAfterRestart,
	NETWORK_TYPE_CHECK_BOUND_MS,
	notePreRestartModemGone,
	resetNetworkTypeRestartChecksForTest,
} from "../modules/modems/network-type-restart-check.ts";
import {
	claimUsbRestart,
	resetUsbModemRestartForTest,
	type UsbRestartAdmission,
	type UsbRestartResult,
	type UsbRestartTarget,
	usbRestartAdmission,
} from "../modules/modems/usb-modem-restart.ts";

const KEY = "usb:platform-xhci-hcd.1.auto-usb-0:1.2";
const TARGET: UsbRestartTarget = {
	stableKey: KEY,
	ifname: "enx000011121314",
	usbDir: "/sys/devices/platform/usb4/4-1/4-1.2",
	vidPid: "0e8d:7127",
	device: "4:3",
};

function fm350(model = "FM350-GL", firmware = "81600.0000.00.29.18.01"): Modem {
	return {
		ifname: "enx000011121314",
		name: "FM350-GL",
		model,
		firmware,
		sim_network: "T-Mobile",
		network_type: {
			supported: {
				"4g": { allowed: "4g", preferred: "none" },
				"5g4g3g": { allowed: "3g|4g|5g", preferred: "4g" },
			},
			active: "5g4g3g",
		},
		config: {
			conn: "11ab26e2",
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
			roaming: false,
			network: "",
		},
	};
}

const MSG = {
	device: 0,
	network_type: "4g",
	roaming: false,
	network: "",
	autoconfig: true,
	apn: "",
	username: "",
	password: "",
};

function harness(
	opts: {
		write?: boolean | undefined;
		target?: UsbRestartTarget | undefined;
		admission?: UsbRestartAdmission;
		restart?: UsbRestartResult;
		duringWrite?: () => void;
		/** Successive answers of the index-to-device check; then true. */
		bound?: boolean[];
		/** ModemManager hands the index to another modem during the carrier read. */
		moveIndexDuringCarrierRead?: boolean;
	} = {},
) {
	const calls: string[] = [];
	const expected: Array<[string, string, string]> = [];
	const moved = { index: false };
	const restart: NetworkTypeRestartDeps = {
		stableKeyFor: () => KEY,
		resolve: async (ifname, stableKey) => {
			calls.push(`resolve:${ifname}:${stableKey}`);
			return "target" in opts ? opts.target : TARGET;
		},
		claim: (target) =>
			(opts.admission ?? "ok") === "ok"
				? {
						ok: true,
						claim: {
							release: () => calls.push("release"),
							run: async () => {
								calls.push(`restart:${target.usbDir}`);
								return opts.restart ?? { kind: "dispatched" };
							},
						},
					}
				: {
						ok: false,
						why: opts.admission as Exclude<UsbRestartAdmission, "ok">,
					},
		readable: async () => true,
		bound: async () => {
			calls.push("bound");
			if (moved.index) return false;
			return opts.bound?.shift() ?? true;
		},
		expect: (stableKey, requested, label) => {
			expected.push([stableKey, requested, label]);
		},
	};
	const deps: ModemApplyDeps = {
		writeConnection: async () => {
			calls.push("writeConnection");
			return true;
		},
		// The carrier lookup before the profile write (Automatic APN): it can
		// wait up to 30 s, and a ModemManager restart there can hand this
		// index to another modem.
		carrierApn: async () => {
			calls.push("carrierApn");
			if (opts.moveIndexDuringCarrierRead) moved.index = true;
			return undefined;
		},
		readConnectionHold: async () => "idle",
		enforceAcrossProfiles: async () => 0,
		disconnect: async () => {
			calls.push("disconnect");
			return true;
		},
		connect: async () => {
			calls.push("connect");
			return true;
		},
		setNetworkTypes: async (_id, allowed) => {
			calls.push(`setNetworkTypes:${allowed}`);
			opts.duringWrite?.();
			return "write" in opts ? opts.write : true;
		},
		autoconfigSupported: () => true,
		networkTypeRestart: restart,
	};
	return { deps, calls, expected };
}

beforeEach(() => {
	for (const id of Object.keys(getModems())) removeModem(Number(id));
	setModem(0, fm350());
	resetDataPathCheckRequestsForTest();
});

afterEach(() => {
	for (const id of Object.keys(getModems())) removeModem(Number(id));
	resetNetworkTypeRestartChecksForTest();
	resetUsbModemRestartForTest();
});

describe("a network-type change on an FM350", () => {
	test("is written, then the module is restarted, and the save says so", async () => {
		const { deps, calls, expected } = harness();

		expect(await applyModemConfig(MSG, deps)).toEqual({
			ok: true,
			reconnected: false,
			restarting: true,
		});
		expect(calls).toEqual([
			`resolve:enx000011121314:${KEY}`,
			"bound",
			"carrierApn",
			"writeConnection",
			"bound",
			"setNetworkTypes:4g",
			`restart:${TARGET.usbDir}`,
			"release",
		]);
		// What it comes back with is checked then, never claimed now.
		expect(expected).toEqual([[KEY, "4g", "FM350-GL"]]);
		expect(getModem(0)?.network_type.active).toBe("5g4g3g");
	});

	test("restarts the module also when the write timed out, which is the usual answer", async () => {
		const { deps, calls } = harness({ write: undefined });

		expect(await applyModemConfig(MSG, deps)).toEqual({
			ok: true,
			reconnected: false,
			restarting: true,
		});
		expect(calls).toContain(`restart:${TARGET.usbDir}`);
	});

	test("is refused before anything is written when the restart cannot start now", async () => {
		for (const admission of ["busy", "cooldown"] as const) {
			const { deps, calls } = harness({ admission });

			expect(await applyModemConfig(MSG, deps)).toEqual({
				ok: false,
				reason: "restart_unavailable",
			});
			expect(calls).toEqual([`resolve:enx000011121314:${KEY}`, "bound"]);
		}
	});

	test("is refused before anything is written when its restart cannot be resolved", async () => {
		// A transient sysfs failure, or a USB mode with no measured restart: this
		// build hangs on the write either way, so nothing is written.
		const { deps, calls } = harness({ target: undefined });

		expect(await applyModemConfig(MSG, deps)).toEqual({
			ok: false,
			reason: "restart_unavailable",
		});
		expect(calls).not.toContain("setNetworkTypes:4g");
		expect(calls).not.toContain("writeConnection");
	});

	test("holds the restart slot through the write, so no other restart can take it", async () => {
		// A second FM350's automatic restart arriving during this modem's 30 s
		// write must find the slot taken, or this one would be left hung.
		const other = { ...TARGET, stableKey: "other", usbDir: "/sys/devices/b" };
		let seen: UsbRestartAdmission | undefined;
		const real = harness({
			duringWrite: () => (seen = usbRestartAdmission(other)),
		});
		const deps = {
			...real.deps,
			networkTypeRestart: {
				...(real.deps.networkTypeRestart as NetworkTypeRestartDeps),
				claim: (target: UsbRestartTarget) => {
					const taken = claimUsbRestart(target);
					if (!taken.ok) return taken;
					return {
						ok: true as const,
						claim: {
							release: taken.claim.release,
							run: async () => {
								taken.claim.release();
								return { kind: "dispatched" as const };
							},
						},
					};
				},
			},
		};

		await applyModemConfig(MSG, deps);
		expect(seen).toBe("busy");
		expect(usbRestartAdmission(other)).toBe("ok");
	});

	test("is refused when the index no longer names the device the restart targets", async () => {
		// After a ModemManager restart two FM350s can trade indices: the mode
		// write and the restart must never reach two different modems.
		const { deps, calls } = harness({ bound: [false] });

		expect(await applyModemConfig(MSG, deps)).toEqual({
			ok: false,
			reason: "restart_unavailable",
		});
		expect(calls).toEqual([`resolve:enx000011121314:${KEY}`, "bound"]);
	});

	test("writes nothing to the radio and restarts nothing when the index moves during the carrier read", async () => {
		// The carrier lookup (and the profile write) sit between the first check
		// and the mode command, each up to 30 s. A ModemManager restart there
		// can hand this index to the other FM350: the index is asked again
		// right before the mode command.
		const { deps, calls, expected } = harness({
			moveIndexDuringCarrierRead: true,
		});

		expect(await applyModemConfig(MSG, deps)).toEqual({
			ok: false,
			reason: "write_failed",
		});
		expect(calls).toEqual([
			`resolve:enx000011121314:${KEY}`,
			"bound",
			"carrierApn",
			"writeConnection",
			"bound",
			"release",
		]);
		expect(expected).toEqual([]);
	});

	test("fails the save when the restart could not be dispatched", async () => {
		const { deps, expected } = harness({ restart: { kind: "failed" } });

		expect(await applyModemConfig(MSG, deps)).toEqual({
			ok: false,
			reason: "write_failed",
		});
		expect(expected).toEqual([]);
	});

	test("a save that keeps the network type restarts nothing", async () => {
		const { deps, calls } = harness();

		expect(
			await applyModemConfig({ ...MSG, network_type: "5g4g3g" }, deps),
		).toEqual({ ok: true, reconnected: false });
		expect(calls.some((call) => call.startsWith("resolve:"))).toBe(false);
		expect(calls.some((call) => call.startsWith("restart:"))).toBe(false);
	});
});

describe("every other modem keeps the plain write", () => {
	for (const [label, modem] of [
		["another model", fm350("RM520N-GL")],
		// The rule is per build: an FM350 on other firmware has its own evidence.
		["an FM350 on other firmware", fm350("FM350-GL", "81600.0000.00.29.22.19")],
	] as const) {
		test(`${label}: no restart is resolved or dispatched`, async () => {
			setModem(0, modem);
			const { deps, calls } = harness();

			expect(await applyModemConfig(MSG, deps)).toEqual({
				ok: true,
				reconnected: false,
			});
			expect(calls).toEqual([
				"carrierApn",
				"writeConnection",
				"setNetworkTypes:4g",
			]);
			expect(getModem(0)?.network_type.active).toBe("4g");
		});
	}
});

describe("a plain network-type write asks for a data-path check", () => {
	// Measured on an FM350-GL on 29.22.19: the write landed and read back, and
	// the data session was gone 9 s later while every listing read connected.
	const other = () => fm350("FM350-GL", "81600.0000.00.29.22.19");

	test("once the write landed", async () => {
		setModem(0, other());
		const { deps } = harness();

		await applyModemConfig(MSG, deps);

		expect([...takeDataPathCheckRequests()]).toEqual([[KEY, "network-type"]]);
		// Taken once: the next poll starts no second check.
		expect(takeDataPathCheckRequests().size).toBe(0);
	});

	test("not when the modem refused the write", async () => {
		setModem(0, other());
		const { deps } = harness({ write: false });

		expect((await applyModemConfig(MSG, deps)).ok).toBe(false);
		expect(takeDataPathCheckRequests().size).toBe(0);
	});

	test("not when the save keeps the network type", async () => {
		setModem(0, other());
		const { deps } = harness();

		await applyModemConfig({ ...MSG, network_type: "5g4g3g" }, deps);

		expect(takeDataPathCheckRequests().size).toBe(0);
	});

	test("not when the module is restarted instead: the restart itself is checked", async () => {
		const { deps, calls } = harness();

		await applyModemConfig(MSG, deps);

		expect(calls.some((call) => call.startsWith("restart:"))).toBe(true);
		expect(takeDataPathCheckRequests().size).toBe(0);
	});
});

describe("the network type a restarted modem comes back with", () => {
	test("is reported as applied when it matches the request", () => {
		expectNetworkTypeAfterRestart(KEY, "4g", "FM350-GL", 0);
		expect(checkNetworkTypeAfterRestart(KEY, "4g", undefined, 80_000)).toEqual({
			kind: "applied",
			label: "FM350-GL",
		});
		// Answered once.
		expect(
			checkNetworkTypeAfterRestart(KEY, "4g", undefined, 90_000),
		).toBeUndefined();
	});

	test("is reported as not applied when the module kept its previous modes", () => {
		// Measured: the timed-out write was not stored, and the FM350 came back on
		// 3G/4G/5G with 4G preferred.
		expectNetworkTypeAfterRestart(KEY, "4g", "FM350-GL", 0);
		expect(
			checkNetworkTypeAfterRestart(KEY, "5g4g3g", undefined, 73_000),
		).toEqual({
			kind: "not-applied",
			label: "FM350-GL",
			requested: "4g",
			active: "5g4g3g",
		});
	});

	test("waits for a reading that has a mode, rather than calling the first one", () => {
		expectNetworkTypeAfterRestart(KEY, "4g", "FM350-GL", 0);
		expect(
			checkNetworkTypeAfterRestart(KEY, null, undefined, 70_000),
		).toBeUndefined();
		expect(checkNetworkTypeAfterRestart(KEY, "4g", undefined, 80_000)).toEqual({
			kind: "applied",
			label: "FM350-GL",
		});
	});

	test("ignores the pre-restart modem object, which may still be listed", () => {
		// A module restart always comes back under a new ModemManager index.
		expectNetworkTypeAfterRestart(KEY, "4g", "FM350-GL", 0, 0);
		expect(
			checkNetworkTypeAfterRestart(KEY, "5g4g3g", 0, 20_000),
		).toBeUndefined();
		expect(checkNetworkTypeAfterRestart(KEY, "4g", 1, 80_000)).toEqual({
			kind: "applied",
			label: "FM350-GL",
		});
	});

	test("counts the same index again once the pre-restart object left the roster", () => {
		// After its own restart ModemManager can hand a single modem index 0 again.
		expectNetworkTypeAfterRestart(KEY, "4g", "FM350-GL", 0, 0);
		notePreRestartModemGone(0);
		expect(checkNetworkTypeAfterRestart(KEY, "5g4g3g", 0, 80_000)).toEqual({
			kind: "not-applied",
			label: "FM350-GL",
			requested: "4g",
			active: "5g4g3g",
		});
	});

	test("says nothing for a modem no restart was waiting on, or one long gone", () => {
		expect(
			checkNetworkTypeAfterRestart(KEY, "4g", undefined, 0),
		).toBeUndefined();
		expectNetworkTypeAfterRestart(KEY, "4g", "FM350-GL", 0);
		expect(
			checkNetworkTypeAfterRestart(
				KEY,
				"5g4g3g",
				undefined,
				NETWORK_TYPE_CHECK_BOUND_MS + 1,
			),
		).toBeUndefined();
	});
});
