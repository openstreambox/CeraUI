/**
 * A save puts its APN into the FM350's attach profile when the modem cannot
 * register.
 *
 * The FM350-GL attaches with context 0. ModemManager writes the APN of a dial
 * into that context, the module keeps it across power cycles, and a modem that
 * lost its registration attaches only with an APN the network accepts. After a
 * dial with a mistyped APN the module therefore stays unregistered, and the
 * corrected save never reached context 0: ModemManager writes it only after
 * registering, and a modem that is not registered is not dialled. The save
 * now writes the profile's APN into the attach profile itself, the way the
 * modem takes it: disabled, at verified low power, then enabled again; once
 * registered it is dialled.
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
} from "../modules/modems/modems.ts";
import {
	getModems,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import type { ProfileActivation } from "../modules/modems/save-dial.ts";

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
};

/** The journal of a save that writes the attach APN and dials. */
const REPAIRED = [
	"write",
	"read-modem",
	"profile",
	"disable",
	"low",
	"eps:internet:ipv4",
	"enable",
	"read-modem",
	"read-modem",
	"up",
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
 * One FM350 behind ModemManager and NetworkManager: the rewrite changes what
 * the reads see, as the module does. `registersAfter` is the state the modem
 * reaches once enabled with the saved APN in its attach profile.
 */
function rig(
	opts: {
		readonly start?: AttachApnRead | undefined;
		readonly moduleApn?: string;
		readonly fail?: ReadonlyArray<string>;
		readonly registersAfter?: string;
		readonly profile?: ProfileActivation;
		readonly profileUnreadable?: boolean;
		readonly attach?: boolean;
		readonly overrides?: Partial<ModemApplyDeps>;
	} = {},
): Rig {
	const journal: string[] = [];
	const failing = [...(opts.fail ?? [])];
	const start = "start" in opts ? opts.start : LOCKED;
	const r: Rig = {
		journal,
		state: start?.state ?? "unknown",
		attachApn: opts.moduleApn ?? "wrong.apn",
		profileApn: undefined,
		deps: undefined as unknown as ModemApplyDeps,
	};
	const failed = (name: string): boolean => {
		const at = failing.indexOf(name);
		if (at === -1) return false;
		failing.splice(at, 1);
		return true;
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
		disable: async () => {
			journal.push("disable");
			if (failed("disable")) return false;
			r.state = "disabled";
			return true;
		},
		powerLow: async () => {
			journal.push("low");
			return !failed("low");
		},
		setInitialEps: async (_device, apn, family) => {
			journal.push(`eps:${apn}:${family}`);
			if (failed("eps")) return false;
			r.attachApn = apn;
			return true;
		},
		enable: async () => {
			journal.push("enable");
			if (failed("enable")) return false;
			r.state =
				r.attachApn === SAVE.apn
					? (opts.registersAfter ?? "registered")
					: "searching";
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
		...(opts.attach === false ? {} : { attachApn: attach }),
		...opts.overrides,
	};
	return r;
}

describe("a save on an FM350 that cannot register writes its attach APN", () => {
	beforeEach(seedModem);

	test("disable, low power, attach APN, enable, then the dial", async () => {
		const r = rig();
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
	});

	test("a disabled FM350, as a failed repair can leave it, is repaired", async () => {
		const r = rig({ start: { ...LOCKED, state: "disabled" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(REPAIRED);
	});

	test("the write is sent even when the module holds the saved APN already", async () => {
		// ModemManager's cached settings are no evidence of what the module
		// holds: the write goes out forced, whatever they say.
		const r = rig({ moduleApn: "internet" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toContain("eps:internet:ipv4");
	});

	test("a modem still searching after the wait: saved, applied, not connected", async () => {
		const r = rig({ registersAfter: "searching" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "applied",
			disconnected: true,
		});
		expect(r.journal).not.toContain("up");
	});

	test("a rewrite that fails is reported, the modem is enabled, nothing is dialled", async () => {
		for (const step of ["disable", "low", "eps"]) {
			seedModem();
			const r = rig({ fail: [step] });
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: false,
				attachApn: "failed",
			});
			expect(r.journal).toContain("enable");
			expect(r.journal.at(-1)).toBe("read-modem");
			expect(r.journal).not.toContain("up");
		}
	});

	test("an enable that fails twice is reported", async () => {
		const r = rig({ fail: ["enable", "enable"] });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal.filter((step) => step === "enable")).toHaveLength(2);
		expect(r.journal).not.toContain("up");
	});

	test("a profile NetworkManager dials by itself after the rewrite is watched", async () => {
		const r = rig({ profile: "changing" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal.slice(-1)).toEqual(["watch"]);
	});

	test("a profile already up after the rewrite counts as connected", async () => {
		const r = rig({ profile: "up" });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).not.toContain("up");
	});

	test("a second save corrects a second mistake: there is no one-attempt limit", async () => {
		const first = rig();
		const typo = { ...SAVE, apn: "internt" };
		// The typo never registers; the rewrite still ran.
		expect((await applyModemConfig(typo, first.deps)).ok).toBe(true);
		expect(first.journal).toContain("eps:internt:ipv4");
		expect(first.state).toBe("searching");

		const second = rig({ moduleApn: "internt" });
		expect(await applyModemConfig(SAVE, second.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(second.journal).toContain("eps:internet:ipv4");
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
		expect(r.journal).toContain("eps:internet:ipv4");
	});

	test("automatic APN with no carrier APN is reported, nothing written", async () => {
		const r = rig();
		expect(
			await applyModemConfig({ ...SAVE, autoconfig: true, apn: "" }, r.deps),
		).toEqual({ ok: true, reconnected: false, attachApn: "failed" });
		expect(r.journal).not.toContain("disable");
	});

	test("a profile that cannot be read is reported, nothing written", async () => {
		const r = rig({ profileUnreadable: true });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).not.toContain("disable");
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
		expect(r.journal).toEqual(["write", "read-modem"]);
	});

	test("a held profile is taken down, repaired, and dialled", async () => {
		const r = rig({ overrides: { readConnectionHold: async () => "held" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(["write", "down", ...REPAIRED.slice(1)]);
	});

	test("a profile this save took down is dialled after a failed repair too", async () => {
		const r = rig({
			fail: ["eps"],
			overrides: {
				readConnectionHold: async () => "held",
				connect: async () => {
					r.journal.push("up");
					return false;
				},
			},
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal.at(-1)).toBe("up");
	});

	test("a profile this save took down that comes up after a failed repair: connected, the dial wrote the attach APN", async () => {
		const r = rig({
			fail: ["eps"],
			overrides: { readConnectionHold: async () => "held" },
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal.at(-1)).toBe("up");
	});

	test("a profile this save took down that NetworkManager activates during the repair is watched, not dialled", async () => {
		const r = rig({
			profile: "changing",
			overrides: { readConnectionHold: async () => "held" },
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual([
			"write",
			"down",
			...REPAIRED.slice(1, -1),
			"watch",
		]);
	});

	test("a profile this save took down that is up again after the repair is not dialled", async () => {
		const r = rig({
			profile: "up",
			overrides: { readConnectionHold: async () => "held" },
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual(["write", "down", ...REPAIRED.slice(1, -1)]);
	});

	test("a profile this save took down whose state cannot be read after the repair is read again, and watched when it still cannot be", async () => {
		const r = rig({
			profile: "unknown",
			overrides: { readConnectionHold: async () => "held" },
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal).toEqual([
			"write",
			"down",
			...REPAIRED.slice(1, -1),
			"watch",
		]);
	});

	test("a profile this save took down that reads idle on the second read is dialled", async () => {
		const reads: ProfileActivation[] = ["unknown", "idle"];
		const r = rig({
			overrides: {
				readConnectionHold: async () => "held",
				readActivation: async () => reads.shift() ?? "unknown",
			},
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(r.journal.at(-1)).toBe("up");
	});

	test("a failed repair stays reported when the profile is found up, not dialled by this save", async () => {
		// The take-down can have done nothing: an old connection still up is
		// no sign that the module holds the saved APN.
		for (const profile of ["up", "changing"] as const) {
			seedModem();
			const r = rig({
				fail: ["eps"],
				profile,
				overrides: { readConnectionHold: async () => "held" },
			});
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: true,
				attachApn: "failed",
			});
			expect(r.journal).not.toContain("up");
		}
	});

	test("a save that waited for the modem lock has that much less time: too little left is reported, nothing sent", async () => {
		const r = rig();
		// The call arrived 100 s before this save's first clock read.
		expect(await applyModemConfig(SAVE, r.deps, -100_000)).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
		expect(r.journal).toEqual(["write", "read-modem", "profile"]);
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

describe("every other save is as before", () => {
	beforeEach(seedModem);

	test("a registered FM350 is dialled, its attach profile untouched", async () => {
		const r = rig({ start: { ...LOCKED, state: "registered" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal).toEqual(["write", "read-modem", "up"]);
	});

	test("a modem with no model on its row that cannot be read is left alone", async () => {
		const r = rig({ start: undefined });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).not.toContain("disable");
	});

	test("another model is never touched", async () => {
		const r = rig({ start: { ...LOCKED, model: "RM520N-GL" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).not.toContain("disable");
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

	test("a harness without the rewrite reads nothing more", async () => {
		const r = rig({ attach: false });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).toEqual(["write"]);
	});

	test("a held profile on a registered modem is taken down and dialled", async () => {
		const r = rig({
			start: { ...LOCKED, state: "registered" },
			overrides: { readConnectionHold: async () => "held" },
		});
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal).toEqual(["write", "down", "read-modem", "up"]);
	});

	test("a write that failed rewrites nothing", async () => {
		const r = rig({ overrides: { writeConnection: async () => false } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: false,
			reason: "write_failed",
		});
		expect(r.journal).not.toContain("read-modem");
	});
});

describe("a failed ModemManager step is logged without its command line", () => {
	test("each kind of failure in words of its own", () => {
		const cmd =
			"mmcli -m 0 --3gpp-set-initial-eps-bearer-settings=apn=secret.apn";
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
