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
 * now writes the attach APN itself, the way the modem takes it: disabled, at
 * verified low power, then enabled again; once registered it is dialled.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import type {
	AttachApnDeps,
	AttachApnRead,
} from "../modules/modems/fm350-attach-apn.ts";
import {
	applyModemConfig,
	type ModemApplyDeps,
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
	apn: "wrong.apn",
	family: "ipv4",
};

type Rig = {
	readonly deps: ModemApplyDeps;
	readonly journal: string[];
	/** The modem's state as each read of it sees it. */
	state: string;
	attachApn: string | undefined;
};

/**
 * One FM350 behind ModemManager and NetworkManager: the rewrite changes what
 * the reads see, as the module does. `registersAfter` is the state the modem
 * reaches once enabled with the saved APN in its attach profile.
 */
function rig(
	opts: {
		readonly start?: AttachApnRead | undefined;
		readonly fail?: ReadonlyArray<string>;
		readonly registersAfter?: string;
		readonly profile?: ProfileActivation;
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
		attachApn: start?.apn,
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
			return { ...start, state: r.state, apn: r.attachApn };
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
		writeConnection: async (_uuid, _config, _carrier, beforeWrite) => {
			await beforeWrite?.();
			journal.push("write");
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
		expect(r.journal).toEqual([
			"write",
			"read-modem",
			"disable",
			"low",
			"eps:internet:ipv4",
			"enable",
			"read-modem",
			"up",
		]);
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

	test("a rewrite that fails is reported, and nothing is dialled", async () => {
		for (const step of ["disable", "low", "eps"]) {
			seedModem();
			const r = rig({ fail: [step] });
			expect(await applyModemConfig(SAVE, r.deps)).toEqual({
				ok: true,
				reconnected: false,
				attachApn: "failed",
			});
			expect(r.journal).not.toContain("up");
		}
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

	test("a second save corrects a second mistake: there is no one-attempt limit", async () => {
		const first = rig();
		const typo = { ...SAVE, apn: "internt" };
		// The typo never registers; the rewrite still ran.
		expect((await applyModemConfig(typo, first.deps)).ok).toBe(true);
		expect(first.journal).toContain("eps:internt:ipv4");
		expect(first.state).toBe("searching");

		const second = rig({
			start: { ...LOCKED, apn: "internt" },
		});
		expect(await applyModemConfig(SAVE, second.deps)).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(second.journal).toContain("eps:internet:ipv4");
	});

	test("saving the same APN again is the retry", async () => {
		seedModem();
		const r = rig();
		const same = { ...SAVE };
		const modem = getModems()[3];
		if (modem?.config) modem.config.apn = SAVE.apn;
		expect(await applyModemConfig(same, r.deps)).toEqual({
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

	test("automatic APN with no carrier APN writes nothing", async () => {
		const r = rig();
		expect(
			await applyModemConfig({ ...SAVE, autoconfig: true, apn: "" }, r.deps),
		).toEqual({ ok: true, reconnected: false });
		expect(r.journal).not.toContain("disable");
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
		expect(r.journal).not.toContain("disable");
		expect(r.journal).toContain("up");
	});

	test("an attach APN that is the saved one already is left alone", async () => {
		const r = rig({ start: { ...LOCKED, apn: "INTERNET" } });
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(r.journal).not.toContain("disable");
	});

	test("a modem that cannot be read is left alone", async () => {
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

	test("a held profile is taken down and dialled, and no rewrite is asked", async () => {
		const r = rig({ overrides: { readConnectionHold: async () => "held" } });
		r.state = "registered";
		expect(await applyModemConfig(SAVE, r.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(r.journal).toEqual(["write", "down", "up"]);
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
