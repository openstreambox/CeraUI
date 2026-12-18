/**
 * A save puts its APN into the FM350's attach profile, and restarts the
 * module where that does not get it registered.
 *
 * The FM350-GL attaches with context 0. ModemManager writes the APN of a dial
 * into that context, the module keeps it across power cycles, and a modem that
 * lost its registration attaches only with an APN the network accepts. After a
 * dial with a mistyped APN the module therefore stays unregistered, and the
 * corrected save never reached context 0: ModemManager writes it only after
 * registering, and a modem that is not registered is not dialled. The save
 * now writes the profile's APN into context 0 through ModemManager's profile
 * manager (the patched plugin cycles the radio when the module is detached),
 * with NetworkManager's autoconnect on the device held from before the
 * profile write until after the save's own dial. A write without an answer,
 * or a modem still not registered after it, restarts the module where a
 * restart is qualified.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { RunAbortError, RunTimeoutError } from "../helpers/run.ts";
import type {
	AttachApnDeps,
	AttachApnRead,
} from "../modules/modems/fm350-attach-apn.ts";
import {
	applyModemConfig,
	type ModemApplyDeps,
	mmcliFailureKind,
	type NetworkTypeRestartDeps,
} from "../modules/modems/modems.ts";
import {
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
 * One FM350 behind ModemManager and NetworkManager: the write changes what
 * the reads see, as the module does. `registersAfter` is the state the modem
 * reaches once its attach profile holds the saved APN.
 */
function rig(
	opts: {
		readonly start?: AttachApnRead | undefined;
		/** NetworkManager's autoconnect on the device, as first read. */
		readonly autoconnect?: "yes" | "no";
		readonly setFails?: boolean;
		readonly registersAfter?: string;
		readonly profile?: ProfileActivation;
		readonly profileUnreadable?: boolean;
		readonly attach?: boolean;
		/** What the module restart does; `unqualified` resolves no target. */
		readonly restart?: UsbRestartResult | "unqualified" | "refused";
		readonly overrides?: Partial<ModemApplyDeps>;
	} = {},
): Rig {
	const journal: string[] = [];
	const start = "start" in opts ? opts.start : LOCKED;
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
			if (start === undefined) return undefined;
			return { ...start, state: r.state };
		},
		profileApn: async () => {
			journal.push("profile");
			return opts.profileUnreadable ? undefined : r.profileApn;
		},
		holdAutoconnect: async () => {
			journal.push("hold");
			return (opts.autoconnect ?? "yes") === "yes";
		},
		releaseAutoconnect: async () => {
			journal.push("release");
		},
		setAttachProfile: async (_device, apn, family) => {
			journal.push(`set:${apn}:${family}`);
			if (opts.setFails) return false;
			r.attachApn = apn;
			r.state =
				apn === SAVE.apn ? (opts.registersAfter ?? "registered") : "searching";
			return true;
		},
		sleep: async () => undefined,
		now: (() => {
			let t = 0;
			return () => {
				t += 1000;
				return t;
			};
		})(),
	};
	const restart: NetworkTypeRestartDeps = {
		stableKeyFor: () => TARGET.stableKey,
		resolve: async () => (opts.restart === "unqualified" ? undefined : TARGET),
		readable: async () => true,
		bound: async () => true,
		claim: () =>
			opts.restart === "refused"
				? { ok: false, why: "cooldown" }
				: {
						ok: true,
						claim: {
							release: () => undefined,
							run: async (reason) => {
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
			// What NetworkManager then holds: the table's APN, nothing when it
			// picks one itself, or the typed one.
			r.profileApn = config.autoconfig ? (carrier?.apn ?? "") : config.apn;
			return true;
		},
		readConnectionHold: async () => "idle",
		enforceAcrossProfiles: async () => 0,
		disconnect: async () => {
			journal.push("down");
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

describe("a save on an FM350 writes its attach APN before any dial", () => {
	beforeEach(seedModem);

	test("hold autoconnect, write the profile, set context 0, wait for the registration, dial, release", async () => {
		const r = rig();
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
	});

	test("a registered FM350 gets the write too, then the dial", async () => {
		// ModemManager skips a write that changes nothing, and the patched
		// plugin cycles the radio only when the module is detached.
		const r = rig({ start: { ...LOCKED, state: "registered" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
	});

	test("autoconnect already off is not held and not turned back on", async () => {
		const r = rig({ autoconnect: "no" });
		expect((await applyModemConfig(SAVE, r.deps)).ok).toBe(true);
		expect(r.journal).toContain("hold");
		expect(r.journal).not.toContain("release");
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

	test("a modem still searching after the wait is restarted, not dialled", async () => {
		const r = rig({ registersAfter: "searching" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			restarting: true,
		});
		expect(r.journal).toContain("restart:attach-apn");
		expect(r.journal).not.toContain("up");
		expect(r.journal.at(-1)).toBe("release");
	});

	test("a write without an answer restarts the module", async () => {
		const r = rig({ setFails: true });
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
			"set:internet:ipv4",
			"restart:attach-apn",
			"release",
		]);
	});

	test("no restart to fall back on: the failure is reported, nothing dialled", async () => {
		for (const restart of [
			"unqualified",
			"refused",
			{ kind: "refused", why: "cooldown" },
			{ kind: "failed" },
		] as const) {
			seedModem();
			const r = rig({ setFails: true, restart });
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

	test("a profile already up after the write counts as connected", async () => {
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
		const first = rig({ restart: "unqualified" });
		expect(await applyModemConfig(typo, first.deps)).toMatchObject({
			ok: true,
			attachApn: "failed",
		});
		expect(first.journal).toContain("set:internt:ipv4");

		seedModem();
		const second = rig();
		expect(await applyModemConfig(SAVE, second.deps)).toMatchObject({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(second.journal).toContain("set:internet:ipv4");
	});

	test("saving the same APN again is the retry", async () => {
		const r = rig();
		const modem = getModems()[3];
		if (modem?.config) modem.config.apn = SAVE.apn;
		expect(await applyModemConfig({ ...SAVE }, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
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

	test("automatic APN with no carrier APN is reported, nothing written, nothing restarted", async () => {
		const r = rig();
		expect(
			await applyModemConfig({ ...SAVE, autoconfig: true, apn: "" }, r.deps),
		).toEqual({ ok: true, reconnected: false, attachApn: "failed" });
		expect(r.journal.some((step) => step.startsWith("set:"))).toBe(false);
		expect(r.journal.some((step) => step.startsWith("restart:"))).toBe(false);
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

	test("a save that waited for the modem lock has that much less time: too little left is reported, nothing sent", async () => {
		const r = rig();
		// The call arrived 100 s before this save's first clock read.
		expect(await applyModemConfig(SAVE, r.deps, -100_000)).toEqual({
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
			"set:internet:ipv4",
			"read-modem",
			"up",
			"release",
		]);
	});

	test("on a connected FM350 is written too", async () => {
		const r = rig({
			start: { ...LOCKED, state: "connected" },
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toMatchObject({
			ok: true,
			attachApn: "applied",
		});
		expect(r.journal).toContain("set:internet:ipv4");
	});

	test("is not dialled while the module restarts", async () => {
		const r = rig({ setFails: true, overrides: held });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			restarting: true,
		});
		expect(r.journal).not.toContain("up");
	});

	test("is dialled after a failed write with no restart; connected by that dial, nothing left to report", async () => {
		const r = rig({
			setFails: true,
			restart: "unqualified",
			overrides: held,
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal.slice(-2)).toEqual(["up", "release"]);
	});

	test("found up after a failed write keeps the failure reported", async () => {
		// The take-down can have done nothing: an old connection still up is
		// no sign that the module holds the saved APN.
		for (const profile of ["up", "changing"] as const) {
			seedModem();
			const r = rig({
				setFails: true,
				restart: "unqualified",
				profile,
				overrides: held,
			});
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: true,
				attachApn: "failed",
			});
			expect(r.journal).not.toContain("up");
		}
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
