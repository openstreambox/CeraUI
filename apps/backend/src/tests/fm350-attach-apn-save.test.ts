/**
 * A save puts its APN into the FM350's attach profile when it changed the APN
 * or finds the modem off the network, and restarts the module only where the
 * write got no answer or left the module detached.
 *
 * The FM350-GL attaches with context 0. ModemManager writes the APN of a dial
 * into that context, the module keeps it across power cycles, and a modem that
 * lost its registration attaches only with an APN the network accepts. After a
 * dial with a mistyped APN the module therefore stays unregistered, and the
 * corrected save never reached context 0: ModemManager writes it only after
 * registering, and a modem that is not registered is not dialled. The save
 * now writes the profile's APN into context 0 through ModemManager's profile
 * manager. The patched plugin cycles the radio when the module is detached and
 * lets the write succeed only on a confirmed attach. NetworkManager's
 * autoconnect on the device is held from before the profile write until after
 * the save's own dial.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { RunAbortError, RunTimeoutError } from "../helpers/run.ts";
import type {
	AttachApnDeps,
	AttachApnRead,
	AttachSetResult,
	AutoconnectHold,
} from "../modules/modems/fm350-attach-apn.ts";
import {
	runModemReadyActivations,
	setModemReadyActivationDepsForTest,
} from "../modules/modems/modem-ready-activation.ts";
import {
	applyModemConfig,
	classifyAttachSetFailure,
	type ModemApplyDeps,
	mmcliFailureKind,
	type NetworkTypeRestartDeps,
	releaseDeviceAutoconnect,
} from "../modules/modems/modems.ts";
import {
	getModem,
	getModems,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import type { ProfileActivation } from "../modules/modems/save-dial.ts";
import type {
	UsbRestartResult,
	UsbRestartTarget,
} from "../modules/modems/usb-modem-restart.ts";

const SAVED_CONFIG = {
	conn: "f350c0de",
	autoconfig: false,
	apn: "wrong.apn",
	username: "",
	password: "",
	roaming: true,
	network: "",
};

const SAVE = {
	device: 3,
	network_type: "auto",
	roaming: true,
	network: "",
	autoconfig: false,
	apn: "internet",
	username: "",
	password: "",
};

function seedModem(): void {
	for (const id of Object.keys(getModems())) removeModem(Number(id));
	setModem(3, {
		ifname: "eth1",
		name: "Fibocom FM350-GL",
		sim_network: "Telekom",
		network_type: {
			supported: { auto: { allowed: "3g|4g|5g", preferred: "5g" } },
			active: "auto",
		},
		config: { ...SAVED_CONFIG },
	});
}

const LOCKED: AttachApnRead = {
	model: "FM350-GL",
	state: "searching",
	family: "ipv4",
	primaryPort: "ttyUSB7",
	identity: { "modem.generic.ports": ["eth1 (net)"] },
};

const TARGET: UsbRestartTarget = {
	stableKey: "usb-1-1",
	ifname: "eth1",
	usbDir: "/sys/bus/usb/devices/1-1",
	vidPid: "0e8d:7127",
	device: "1:2",
};

/** The journal of a save that writes the attach APN and dials. */
const REPAIRED = [
	"read-modem",
	"hold",
	"write",
	"profile",
	"read-modem",
	"set:internet:ipv4",
	"read-modem",
	"up",
	"release",
];

type Rig = {
	readonly deps: ModemApplyDeps;
	readonly journal: string[];
	/** The modem's state as each read of it sees it. */
	state: string;
	/** The APN in the module's attach profile. */
	attachApn: string | undefined;
	/** The APN the save left in the NetworkManager profile. */
	profileApn: string | undefined;
};

/**
 * One FM350 behind ModemManager and NetworkManager. A write that ends `ok`
 * is a confirmed attach; `shownAfter` is the state ModemManager shows after
 * it, which can lag behind the module.
 */
function rig(
	opts: {
		readonly start?: AttachApnRead | undefined;
		/** What the hold of NetworkManager's autoconnect ends with. */
		readonly hold?: AutoconnectHold | "throws";
		/** Whether autoconnect reads back on after the release. */
		readonly released?: boolean;
		readonly set?: AttachSetResult | "throws";
		/** The state ModemManager shows after a write that ended `ok`. */
		readonly shownAfter?: string;
		/** The state ModemManager shows after a write that failed. */
		readonly failedAfter?: string;
		/** The state the modem is in after the take-down. */
		readonly downTo?: string;
		readonly profile?: ProfileActivation;
		readonly profileUnreadable?: boolean;
		readonly attach?: boolean;
		/** How long the profile write takes on the save's clock. */
		readonly writeTakesMs?: number;
		/** What the module restart does; `unqualified` resolves no target. */
		readonly restart?: UsbRestartResult | "unqualified" | "refused";
		/** The state ModemManager shows once the restart resolved its device. */
		readonly beforeDispatch?: string;
		readonly overrides?: Partial<ModemApplyDeps>;
	} = {},
): Rig {
	const journal: string[] = [];
	const start = "start" in opts ? opts.start : LOCKED;
	let t = 0;
	const r: Rig = {
		journal,
		state: start?.state ?? "unknown",
		attachApn: "wrong.apn",
		profileApn: undefined,
		deps: undefined as unknown as ModemApplyDeps,
	};
	const attach: AttachApnDeps = {
		read: async () => {
			journal.push("read-modem");
			if (start === undefined || r.state === "unreadable") return undefined;
			return { ...start, state: r.state };
		},
		profileApn: async () => {
			journal.push("profile");
			return opts.profileUnreadable ? undefined : r.profileApn;
		},
		holdAutoconnect: async () => {
			journal.push("hold");
			if (opts.hold === "throws") throw new Error("nmcli");
			return opts.hold ?? "held";
		},
		releaseAutoconnect: async () => {
			journal.push("release");
			return opts.released ?? true;
		},
		setAttachProfile: async (_device, apn, family, timeoutMs) => {
			journal.push(`set:${apn}:${family}`);
			expect(timeoutMs).toBe(45_000);
			const result = opts.set ?? "ok";
			if (result === "throws") throw new Error("mmcli");
			if (result === "ok") {
				r.attachApn = apn;
				r.state = opts.shownAfter ?? "registered";
			} else if (opts.failedAfter !== undefined) {
				r.state = opts.failedAfter;
			}
			return result;
		},
		sleep: async () => undefined,
		now: () => {
			t += 1000;
			return t;
		},
	};
	const restart: NetworkTypeRestartDeps = {
		stableKeyFor: () => TARGET.stableKey,
		resolve: async () => (opts.restart === "unqualified" ? undefined : TARGET),
		readable: async () => true,
		bound: async () => {
			if (opts.beforeDispatch !== undefined) r.state = opts.beforeDispatch;
			return true;
		},
		claim: () =>
			opts.restart === "refused"
				? { ok: false, why: "cooldown" }
				: {
						ok: true,
						claim: {
							release: () => undefined,
							run: async (reason, guard) => {
								if (guard !== undefined && !(await guard())) {
									journal.push("restart-refused");
									return { kind: "refused", why: "guard" };
								}
								journal.push(`restart:${reason}`);
								return typeof opts.restart === "object"
									? opts.restart
									: { kind: "dispatched" };
							},
						},
					},
		expect: () => undefined,
	};
	r.deps = {
		writeConnection: async (_uuid, config, carrier, beforeWrite) => {
			await beforeWrite?.();
			journal.push("write");
			t += opts.writeTakesMs ?? 0;
			// What NetworkManager then holds: the table's APN, nothing when it
			// picks one itself, or the typed one.
			r.profileApn = config.autoconfig ? (carrier?.apn ?? "") : config.apn;
			return true;
		},
		readConnectionHold: async () => "idle",
		enforceAcrossProfiles: async () => 0,
		disconnect: async () => {
			journal.push("down");
			if (opts.downTo !== undefined) r.state = opts.downTo;
			else if (r.state === "connected" || r.state === "connecting")
				r.state = "registered";
			return true;
		},
		connect: async () => {
			journal.push("up");
			return true;
		},
		watch: async () => {
			journal.push("watch");
			return true;
		},
		readActivation: async () => opts.profile ?? "idle",
		readRegistered: async () => r.state === "registered",
		setNetworkTypes: async () => {
			journal.push("mode");
			return true;
		},
		autoconfigSupported: () => true,
		networkTypeRestart: restart,
		...(opts.attach === false ? {} : { attachApn: attach }),
		...opts.overrides,
	};
	return r;
}

const held = { readConnectionHold: async () => "held" as const };

function savedApn(apn: string): void {
	const modem = getModems()[3];
	if (modem?.config) modem.config.apn = apn;
}

describe("a save on an FM350 writes its attach APN before any dial", () => {
	beforeEach(seedModem);

	test("hold autoconnect, write the profile, read again, set context 0, wait for the registration, dial, release", async () => {
		const r = rig();
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
		expect(r.attachApn).toBe("internet");
	});

	test("a registered FM350 gets the write when the save changed its APN", async () => {
		const r = rig({ start: { ...LOCKED, state: "registered" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
	});

	test("a registered FM350 whose APN the save did not change gets no write", async () => {
		savedApn(SAVE.apn);
		const r = rig({ start: { ...LOCKED, state: "registered" } });
		expect(await applyModemConfig({ ...SAVE, roaming: false }, r.deps)).toEqual(
			{ ok: true, reconnected: true },
		);
		expect(r.journal).toEqual(["read-modem", "hold", "write", "up", "release"]);
	});

	test("the same APN on a modem off the network is written: saving again is the retry", async () => {
		savedApn(SAVE.apn);
		const r = rig();
		expect(await applyModemConfig({ ...SAVE }, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
	});

	test("the same APN on a modem that registered by the second read is not written", async () => {
		savedApn(SAVE.apn);
		const r = rig({
			overrides: {
				writeConnection: async (_uuid, config, _carrier, beforeWrite) => {
					await beforeWrite?.();
					r.journal.push("write");
					r.profileApn = config.apn;
					r.state = "registered";
					return true;
				},
			},
		});
		expect(await applyModemConfig({ ...SAVE }, r.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal.some((step) => step.startsWith("set:"))).toBe(false);
	});

	test("autoconnect already off is not held and not turned back on", async () => {
		const r = rig({ hold: "none" });
		expect((await applyModemConfig(SAVE, r.deps)).ok).toBe(true);
		expect(r.journal).toContain("hold");
		expect(r.journal).not.toContain("release");
	});

	test("a hold that could not be confirmed is given back all the same", async () => {
		for (const hold of ["unconfirmed", "throws"] as const) {
			seedModem();
			const r = rig({ hold });
			expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
				ok: true,
				attachApn: "applied",
			});
			expect(r.journal.at(-1)).toBe("release");
		}
	});

	test("a release that does not read back on leaves the save's outcome as it is", async () => {
		const r = rig({ released: false });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal.at(-1)).toBe("release");
	});

	test("a modem without a usable primary port is written without a hold", async () => {
		for (const primaryPort of [undefined, "../ttyUSB7"]) {
			seedModem();
			const r = rig({ start: { ...LOCKED, primaryPort } });
			expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
				ok: true,
				attachApn: "applied",
			});
			expect(r.journal).not.toContain("hold");
			expect(r.journal).not.toContain("release");
		}
	});

	test("a confirmed attach ModemManager does not show yet is reported, neither dialled nor restarted", async () => {
		const r = rig({ shownAfter: "searching" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "applied",
			disconnected: true,
		});
		expect(r.journal).not.toContain("up");
		expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
		expect(r.journal.at(-1)).toBe("release");
	});

	test("a write without an answer, or one that left the module detached, restarts the module", async () => {
		for (const set of ["silent", "detached"] as const) {
			seedModem();
			const r = rig({ set });
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: false,
				restarting: true,
			});
			expect(r.journal).toEqual([
				"read-modem",
				"hold",
				"write",
				"profile",
				"read-modem",
				"set:internet:ipv4",
				"read-modem",
				"read-modem",
				"restart:attach-apn",
				"release",
			]);
		}
	});

	test("a modem that starts a connection while its restart is prepared is not restarted", async () => {
		for (const beforeDispatch of ["connecting", "connected", "unreadable"]) {
			seedModem();
			const r = rig({ set: "silent", beforeDispatch });
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: false,
				attachApn: "failed",
			});
			expect(r.journal).toContain("restart-refused");
			expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
			expect(r.journal).not.toContain("up");
		}
	});

	test("a failed write on a modem ModemManager then cannot be read on is not restarted", async () => {
		const r = rig({ set: "silent", failedAfter: "unreadable" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal.some((step) => step.startsWith("restart"))).toBe(false);
		expect(r.journal).not.toContain("up");
	});

	test("a write ModemManager refused restarts nothing and dials nothing", async () => {
		for (const set of ["refused", "throws"] as const) {
			seedModem();
			const r = rig({ set });
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: false,
				attachApn: "failed",
			});
			expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
			expect(r.journal).not.toContain("up");
			expect(r.journal.at(-1)).toBe("release");
		}
	});

	test("a failed write on a modem ModemManager then shows on its way up is not restarted", async () => {
		for (const failedAfter of ["connecting", "connected"]) {
			seedModem();
			const r = rig({ set: "silent", failedAfter });
			expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
				ok: true,
				attachApn: "failed",
			});
			expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
			expect(r.journal).not.toContain("up");
		}
	});

	test("a modem NetworkManager dialled by itself before the second read is not written", async () => {
		const r = rig({
			overrides: {
				writeConnection: async (_uuid, config, _carrier, beforeWrite) => {
					await beforeWrite?.();
					r.journal.push("write");
					r.profileApn = config.apn;
					r.state = "connecting";
					return true;
				},
			},
		});
		expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
			ok: true,
			attachApn: "failed",
		});
		expect(r.journal.some((step) => step.startsWith("set:"))).toBe(false);
		expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
	});

	test("no restart to fall back on: the failure is reported, nothing dialled", async () => {
		for (const restart of [
			"unqualified",
			"refused",
			{ kind: "refused", why: "cooldown" },
			{ kind: "failed" },
		] as const) {
			seedModem();
			const r = rig({ set: "detached", restart });
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: false,
				attachApn: "failed",
			});
			expect(r.journal).not.toContain("up");
			expect(r.journal.at(-1)).toBe("release");
		}
	});

	test("a profile NetworkManager dials by itself after the write is watched", async () => {
		const r = rig({ profile: "changing" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal.slice(-2)).toEqual(["watch", "release"]);
	});

	test("a profile already up after a confirmed attach counts as connected", async () => {
		const r = rig({ profile: "up" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).not.toContain("up");
	});

	test("a second save corrects a second mistake: there is no one-attempt limit", async () => {
		const typo = { ...SAVE, apn: "internt" };
		const first = rig({ set: "detached", restart: "unqualified" });
		expect(await applyModemConfig(typo, first.deps)).toMatchObject({
			ok: true,
			attachApn: "failed",
		});
		expect(first.journal).toContain("set:internt:ipv4");

		seedModem();
		savedApn("internt");
		const second = rig();
		expect(await applyModemConfig(SAVE, second.deps)).toMatchObject({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(second.journal).toContain("set:internet:ipv4");
	});

	test("automatic APN uses the carrier table's APN", async () => {
		const r = rig({
			overrides: {
				carrierApn: async () => ({ apn: "internet", simId: "s1" }),
			},
		});
		expect(
			await applyModemConfig({ ...SAVE, autoconfig: true, apn: "" }, r.deps),
		).toMatchObject({ ok: true, attachApn: "applied" });
		expect(r.journal).toContain("set:internet:ipv4");
	});

	test("automatic APN with no carrier APN on a modem off the network is reported, nothing written, nothing restarted", async () => {
		const r = rig();
		expect(
			await applyModemConfig({ ...SAVE, autoconfig: true, apn: "" }, r.deps),
		).toEqual({ ok: true, reconnected: false, attachApn: "failed" });
		expect(r.journal.some((step) => step.startsWith("set:"))).toBe(false);
		expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
	});

	test("automatic APN with no carrier APN on a registered modem dials as before", async () => {
		const r = rig({ start: { ...LOCKED, state: "registered" } });
		expect(
			await applyModemConfig({ ...SAVE, autoconfig: true, apn: "" }, r.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(r.journal.some((step) => step.startsWith("set:"))).toBe(false);
	});

	test("a profile that cannot be read is reported, nothing written, nothing restarted", async () => {
		const r = rig({ profileUnreadable: true });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).toEqual([
			"read-modem",
			"hold",
			"write",
			"profile",
			"release",
		]);
	});

	test("an FM350 row whose modem cannot be read is reported", async () => {
		const modem = getModems()[3];
		if (modem) modem.model = "FM350-GL";
		const r = rig({ start: undefined });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).toEqual(["read-modem", "write"]);
	});

	test("a save that waited for the modem lock too long reads nothing, holds nothing and reports it", async () => {
		const modem = getModems()[3];
		if (modem) modem.model = "FM350-GL";
		const r = rig();
		// The call arrived 100 s before this save's first clock read.
		expect(await applyModemConfig(SAVE, r.deps, -100_000)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).toEqual(["write"]);
	});

	test("a late save on a row with no model yet reads nothing and dials as before", async () => {
		const r = rig({ start: { ...LOCKED, state: "registered" } });
		expect(await applyModemConfig(SAVE, r.deps, -100_000)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal).toEqual(["write", "up"]);
	});

	test("a profile write that left too little time for the attach write is reported, nothing sent", async () => {
		const r = rig({ writeTakesMs: 25_000 });
		expect(await applyModemConfig(SAVE, r.deps, 0)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal.some((step) => step.startsWith("set:"))).toBe(false);
		expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
		expect(r.journal.at(-1)).toBe("release");
	});

	test("a save that did not wait long is repaired as usual", async () => {
		const r = rig();
		expect(await applyModemConfig(SAVE, r.deps, 0)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
	});
});

describe("a profile the save took down", () => {
	beforeEach(seedModem);

	test("is written, then dialled", async () => {
		const r = rig({ overrides: held });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual([
			"read-modem",
			"hold",
			"write",
			"down",
			"profile",
			"read-modem",
			"set:internet:ipv4",
			"read-modem",
			"up",
			"release",
		]);
	});

	test("on a connected FM350 is written once the take-down ended the connection", async () => {
		const r = rig({
			start: { ...LOCKED, state: "connected" },
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toContain("set:internet:ipv4");
	});

	test("whose take-down did nothing is not written, not restarted, and stays reported", async () => {
		const r = rig({
			start: { ...LOCKED, state: "connected" },
			downTo: "connected",
			profile: "up",
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal.some((step) => step.startsWith("set:"))).toBe(false);
		expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
		expect(r.journal).not.toContain("up");
	});

	test("is not dialled while the module restarts", async () => {
		const r = rig({ set: "silent", overrides: held });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			restarting: true,
		});
		expect(r.journal).not.toContain("up");
	});

	test("is not dialled after a failed write with no restart while the modem is not registered", async () => {
		const r = rig({
			set: "detached",
			restart: "unqualified",
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).not.toContain("up");
		expect(r.journal.at(-1)).toBe("release");
	});

	test("is dialled after a failed write when ModemManager shows the modem registered; connected by that dial, nothing left to report", async () => {
		const r = rig({
			set: "refused",
			failedAfter: "registered",
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal.slice(-2)).toEqual(["up", "release"]);
	});

	test("found up after a failed write is no reconnect, and the failure stays reported", async () => {
		// The take-down can have done nothing: an old connection still up is
		// no sign that the module holds the saved APN.
		const r = rig({
			set: "refused",
			profile: "up",
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).not.toContain("up");
	});

	test("found up only on the second read after a failed write is no reconnect either", async () => {
		const reads: ProfileActivation[] = ["unknown", "up"];
		const r = rig({
			set: "refused",
			failedAfter: "registered",
			overrides: {
				...held,
				readActivation: async () => reads.shift() ?? "up",
			},
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).not.toContain("up");
	});

	test("activating by itself after a failed write is watched, and the failure stays reported", async () => {
		const r = rig({
			set: "refused",
			profile: "changing",
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "failed",
		});
		expect(r.journal).not.toContain("up");
	});

	test("whose state cannot be read after the write is read again, and watched when it still cannot be", async () => {
		const r = rig({ profile: "unknown", overrides: held });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal.slice(-2)).toEqual(["watch", "release"]);
	});

	test("that reads idle on the second read is dialled", async () => {
		const reads: ProfileActivation[] = ["unknown", "idle"];
		const r = rig({
			overrides: {
				...held,
				readActivation: async () => reads.shift() ?? "unknown",
			},
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal.slice(-2)).toEqual(["up", "release"]);
	});
});

/**
 * NetworkManager takes the save's `nmcli conn down` for the operator's wish and
 * leaves the profile down, autoconnect or not, until somebody activates it. A
 * save that ends without a dial of its own leaves that one dial to the redial,
 * whoever keeps the profile up otherwise.
 */
describe("a profile the save took down and did not dial", () => {
	const POLL_MS = 30_000;
	const HOUR = 3_600_000 / POLL_MS;
	/** The redial's clock: it starts when the save has ended. */
	let now: number;
	let connected: boolean;
	let dials: number[];

	beforeEach(() => {
		seedModem();
		now = 0;
		connected = false;
		dials = [];
		setModemReadyActivationDepsForTest({
			now: () => now,
			stableKey: () => TARGET.stableKey,
			readRegistration: async (id) => getModem(id)?.status?.connection,
			resolveDevice: async () => "eth1",
			readDevice: async (_device, property) => {
				if (property === "GENERAL.STATE")
					return [connected ? "100 (connected)" : "30 (disconnected)"];
				return [connected ? SAVED_CONFIG.conn : ""];
			},
			// NetworkManager keeps an FM350's profile up by itself.
			readAutoconnect: async () => "yes",
			automaticReady: async () => false,
			backgroundMutate: async (_key, run) => ({
				ok: true,
				value: await run(),
			}),
			connect: async () => {
				dials.push(now);
				connected = true;
				return true;
			},
		});
	});

	afterEach(() => setModemReadyActivationDepsForTest(null));

	/** Status polls after the save; the modem is registered from then on. */
	async function poll(times: number, registeredAt = 0): Promise<void> {
		for (let i = 0; i < times; i++) {
			now += POLL_MS;
			const modem = getModem(3);
			if (modem === undefined) throw new Error("the modem is gone");
			setModem(3, {
				...modem,
				status: {
					connection: now >= registeredAt ? "registered" : "searching",
					network: "",
					network_type: "",
					signal: 50,
					roaming: false,
				},
			});
			await runModemReadyActivations();
		}
	}

	const ENDINGS: readonly (readonly [string, Parameters<typeof rig>[0]])[] = [
		[
			"after an attach write ModemManager shows no registration for yet",
			{ shownAfter: "searching" },
		],
		["after an attach write the module refused", { set: "refused" }],
		[
			"after an attach write that left the module detached, with no restart for it",
			{ set: "detached", restart: "unqualified" },
		],
	];
	for (const [ending, opts] of ENDINGS)
		test(`${ending} is dialled once when it registers`, async () => {
			const r = rig({ ...opts, overrides: held });
			expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
				ok: true,
				reconnected: false,
			});
			expect(r.journal).toContain("down");
			expect(r.journal).not.toContain("up");

			await poll(HOUR, 60_000);
			expect(dials).toEqual([60_000]);
		});

	test("because NetworkManager was working on it is dialled once when that brought nothing up", async () => {
		const r = rig({
			profile: "changing",
			overrides: { ...held, watch: async () => false },
		});
		expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).not.toContain("up");

		await poll(HOUR);
		expect(dials).toEqual([POLL_MS]);
	});

	test("because it was still up is not dialled, also not once the operator takes it down", async () => {
		const r = rig({ set: "refused", profile: "up", overrides: held });
		connected = true;
		expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
			ok: true,
			reconnected: false,
		});
		await poll(1);

		connected = false;
		await poll(2);
		expect(dials).toEqual([]);
	});

	test("because the module restarts is left to its first activation", async () => {
		const r = rig({ set: "silent", overrides: held });
		expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
			restarting: true,
		});
		await poll(2);
		expect(dials).toEqual([]);
	});

	test("is not owed a dial after one of the save's own that failed: NetworkManager is free to try again", async () => {
		const r = rig({
			overrides: {
				...held,
				connect: async () => {
					r.journal.push("up");
					return false;
				},
			},
		});
		expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).toContain("up");
		await poll(2);
		expect(dials).toEqual([]);
	});

	test("nor after a save that took nothing down", async () => {
		const r = rig({ set: "refused" });
		expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).not.toContain("down");
		await poll(2);
		expect(dials).toEqual([]);
	});
});

describe("every other save is as before", () => {
	beforeEach(seedModem);

	test("a connected FM350 the save did not take down is left alone", async () => {
		const r = rig({ start: { ...LOCKED, state: "connected" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).toEqual(["read-modem", "hold", "write", "release"]);
	});

	test("a disabled or locked FM350 is not written", async () => {
		for (const state of ["disabled", "locked", "enabling"]) {
			seedModem();
			const r = rig({ start: { ...LOCKED, state } });
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: false,
			});
			expect(r.journal).toEqual(["read-modem", "write"]);
		}
	});

	test("a modem with no model on its row that cannot be read is left alone", async () => {
		const r = rig({ start: undefined });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).toEqual(["read-modem", "write"]);
	});

	test("another model is never touched", async () => {
		const r = rig({ start: { ...LOCKED, model: "RM520N-GL" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).toEqual(["read-modem", "write"]);
	});

	test("a modem whose row names another model is not even read", async () => {
		const modem = getModems()[3];
		if (modem) modem.model = "RM520N-GL";
		const r = rig();
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).toEqual(["write"]);
	});

	test("a harness without the attach write reads nothing more", async () => {
		const r = rig({ attach: false });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).toEqual(["write"]);
	});

	test("a write that failed sets nothing and gives the hold back", async () => {
		const r = rig({ overrides: { writeConnection: async () => false } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: false,
			reason: "write_failed",
		});
		expect(r.journal).toEqual(["read-modem", "hold", "release"]);
	});
});

describe("a failed attach write is classified by what the plugin and mmcli said", () => {
	const cmd = "mmcli -m 0 --3gpp-profile-manager-set=profile-id=0";
	const failed = (stderr: string) =>
		Object.assign(new Error(`${cmd} exited with code 1`), {
			code: 1,
			stdout: "",
			stderr,
		});

	test("no answer, detached, timed out, and everything else", () => {
		expect(classifyAttachSetFailure(new RunTimeoutError(cmd, "", ""))).toBe(
			"silent",
		);
		expect(
			classifyAttachSetFailure(
				failed(
					"error: couldn't set profile: 'fm350gl attach check: no answer: x'",
				),
			),
		).toBe("silent");
		expect(
			classifyAttachSetFailure(
				failed(
					"error: couldn't set profile: 'fm350gl attach check: detached: x'",
				),
			),
		).toBe("detached");
		expect(classifyAttachSetFailure(failed("error: Timeout was reached"))).toBe(
			"silent",
		);
		for (const stderr of [
			"error: couldn't set profile: 'fm350gl attach check: not checked: x'",
			"error: couldn't set profile: 'Cannot set profile: wrong state'",
			"",
		])
			expect(classifyAttachSetFailure(failed(stderr))).toBe("refused");
		expect(classifyAttachSetFailure(new RunAbortError(cmd))).toBe("refused");
		expect(classifyAttachSetFailure(new Error(cmd))).toBe("refused");
	});
});

describe("ending the autoconnect hold", () => {
	const reads = (...answers: Array<string | undefined>) => {
		let sets = 0;
		return {
			run: () =>
				releaseDeviceAutoconnect(
					"ttyUSB3",
					async () => {
						sets++;
					},
					async () => answers.shift(),
				),
			sets: () => sets,
		};
	};

	test("a modem that left NetworkManager has no hold to end", async () => {
		const gone = reads("gone");
		expect(await gone.run()).toBe(true);
		expect(gone.sets()).toBe(1);
	});

	test("a modem that leaves between the two attempts counts the same", async () => {
		expect(await reads("no", "gone").run()).toBe(true);
	});

	test("an unreadable or still held device is not released", async () => {
		expect(await reads(undefined, undefined).run()).toBe(false);
		expect(await reads("no", "no").run()).toBe(false);
		expect(await reads(undefined, "yes").run()).toBe(true);
	});
});

describe("a failed ModemManager step is logged without its command line", () => {
	test("each kind of failure in words of its own", () => {
		const cmd =
			"mmcli -m 0 --3gpp-profile-manager-set=profile-id=0,apn=secret.apn,ip-type=ipv4";
		const kinds = [
			mmcliFailureKind(new RunTimeoutError(cmd, "", "")),
			mmcliFailureKind(new RunAbortError(cmd)),
			mmcliFailureKind(
				Object.assign(new Error(`${cmd} exited with code 1: apn=secret.apn`), {
					code: 1,
				}),
			),
			mmcliFailureKind(new Error(cmd)),
		];
		expect(kinds).toEqual([
			"timed out",
			"aborted",
			"exit status 1",
			"did not run",
		]);
		for (const kind of kinds) expect(kind).not.toContain("secret");
	});
});
