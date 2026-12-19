/**
 * A modem-config save reconnects the bearer only when it must.
 *
 * Operator report: toggling the roaming permission or the automatic-APN switch
 * pushed the modem through a fresh search/reconnect cycle. Root cause, read off
 * a live Rock 5B+ (2026-08-17): `applyModemConfig` ran `nmcli conn down`
 * UNCONDITIONALLY at the end of every save. The board's own journal recorded it
 * firing against a modem that held no bearer at all —
 * `nmDisconnect err: … '091ca73b-…' is not an active connection` — so the tear-down
 * ran whether or not anything had changed and whether or not there was anything
 * to tear down.
 *
 * NetworkManager 1.42.4 on that board cannot absorb a gsm change into a live
 * bearer (`nmcli device reapply` refuses every property outside its allowlist,
 * and the modem device answers `Device is not activated`), so the reconnect
 * genuinely IS the only way to apply a real edit to a connected modem — which is
 * exactly why it must be spent on real edits and nothing else.
 *
 * The decision table itself lives in `@ceraui/rpc`
 * (`modem-apply-scope.test.ts`), shared with the dialog so the warning the
 * operator reads and the action the device takes cannot disagree. What is pinned
 * HERE is the wiring: that `applyModemConfig` asks the question at all, and that
 * its answer decides whether `nmcli conn down` is spawned.
 *
 * And the other half of a reconnect: `nmcli conn down` is a disconnect the user
 * asked for as far as NetworkManager is concerned, so it holds the profile back
 * from autoconnect afterwards. On a ROCK 5B+ with a cellular modem a save that
 * changed the APN left the modem registered and disconnected for the 10 minutes
 * it was watched, with the reply saying `reconnected: true`. The save therefore
 * dials what it took down, and `reconnected` is NetworkManager's answer to that
 * dial.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import type { ModemConnectionHold } from "@ceraui/rpc/schemas";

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
	conn: "11ab26e2",
	autoconfig: false,
	apn: "internet",
	username: "",
	password: "",
	roaming: true,
	network: "",
};

const SAVED_MSG = {
	device: 2,
	network_type: "4g3g",
	roaming: true,
	network: "",
	autoconfig: false,
	apn: "internet",
	username: "",
	password: "",
};

function seedModem(): void {
	for (const id of Object.keys(getModems())) removeModem(Number(id));
	setModem(2, {
		ifname: "wwan0",
		name: "Quectel RM530N-GL",
		sim_network: "Movistar",
		network_type: {
			supported: { "4g3g": { allowed: "3g|4g", preferred: "4g" } },
			active: "4g3g",
		},
		config: { ...SAVED_CONFIG },
	});
}

type Spy = {
	readonly deps: ModemApplyDeps;
	readonly disconnected: string[];
	readonly dialled: string[];
	/** Profiles whose dial by NetworkManager the save waited for. */
	readonly watched: string[];
	/** Every effect in the order it ran. */
	readonly journal: string[];
	readonly written: string[];
	readonly modes: string[];
	/** When the hold was read, relative to the profile write. */
	readonly holdReads: Array<"before-write" | "after-write">;
};

/**
 * The profile as it is before the save writes it.
 *
 * NetworkManager checks autoconnect again on every profile update, so the
 * write itself starts a dial on a profile that is idle and free to
 * autoconnect: `idle` therefore reads `held` once the write has landed. A
 * profile somebody took down by hand stays blocked across the update and
 * stays idle: that is `blocked`.
 */
type ProfileBeforeSave = ModemConnectionHold | "blocked";

/** What the save reads right before its dial: the profile, then the modem. */
function readNow(
	profile: ProfileActivation,
	registered: boolean | undefined,
): Pick<ModemApplyDeps, "readActivation" | "readRegistered"> {
	return {
		readActivation: async () => profile,
		readRegistered: async () => registered,
	};
}

function spyDeps(
	profile: ProfileBeforeSave,
	overrides: Partial<ModemApplyDeps> = {},
): Spy {
	const disconnected: string[] = [];
	const dialled: string[] = [];
	const watched: string[] = [];
	const journal: string[] = [];
	const written: string[] = [];
	const modes: string[] = [];
	const holdReads: Array<"before-write" | "after-write"> = [];
	let writeLanded = false;
	return {
		disconnected,
		dialled,
		watched,
		journal,
		written,
		modes,
		holdReads,
		deps: {
			// The real writer awaits `beforeWrite` right before it dispatches the
			// profile write, after its own lookups and records.
			writeConnection: async (uuid, _config, _carrier, beforeWrite) => {
				await beforeWrite?.();
				written.push(uuid);
				journal.push("write");
				writeLanded = true;
				return true;
			},
			readConnectionHold: async () => {
				holdReads.push(writeLanded ? "after-write" : "before-write");
				if (profile === "blocked") return "idle";
				if (profile === "idle") return writeLanded ? "held" : "idle";
				return profile;
			},
			enforceAcrossProfiles: async () => 0,
			disconnect: async (uuid) => {
				disconnected.push(uuid);
				journal.push("down");
				return true;
			},
			connect: async (uuid) => {
				dialled.push(uuid);
				journal.push("up");
				return true;
			},
			watch: async (uuid) => {
				watched.push(uuid);
				journal.push("watch");
				return true;
			},
			setNetworkTypes: async (id, allowed, preferred) => {
				modes.push(`${id}:${allowed}:${preferred}`);
				journal.push("mode");
				return true;
			},
			autoconfigSupported: () => true,
			...overrides,
		},
	};
}

describe("the save spends a reconnect only on a real change", () => {
	beforeEach(seedModem);

	test("re-saving an untouched dialog never touches the bearer", async () => {
		const spy = spyDeps("held");

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(spy.disconnected).toEqual([]);
		// The profile write still happens: todo 50's ranking can re-point the save
		// at a different duplicate, so skipping it would leave the operator's
		// values on a profile NetworkManager is not using.
		expect(spy.written).toEqual(["11ab26e2"]);
	});

	test("roaming toggled off and back on is an untouched save", async () => {
		const spy = spyDeps("held");

		await applyModemConfig(
			{ ...SAVED_MSG, roaming: false },
			spyDeps("idle").deps,
		);
		seedModem();
		expect(
			await applyModemConfig({ ...SAVED_MSG, roaming: true }, spy.deps),
		).toEqual({ ok: true, reconnected: false });
		expect(spy.disconnected).toEqual([]);
	});

	test("toggling roaming on a CONNECTED modem does reconnect, and says so", async () => {
		const spy = spyDeps("held");

		expect(
			await applyModemConfig({ ...SAVED_MSG, roaming: false }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.disconnected).toEqual(["11ab26e2"]);
	});

	test("toggling automatic APN on an IDLE profile reconnects nothing", async () => {
		// The board's live state: the Quectel sits in `searching`, its profile
		// unattached, so the old unconditional `conn down` could only ever error.
		const spy = spyDeps("idle");

		expect(
			await applyModemConfig(
				{ ...SAVED_MSG, autoconfig: true, apn: "" },
				spy.deps,
			),
		).toEqual({ ok: true, reconnected: false });
		expect(spy.disconnected).toEqual([]);
	});

	test("an unreadable hold still reconnects, so the setting cannot be silently dropped", async () => {
		const spy = spyDeps("unknown");

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.disconnected).toEqual(["11ab26e2"]);
	});

	test("a write that failed reconnects nothing and is still reported as failed", async () => {
		const spy = spyDeps("held", { writeConnection: async () => false });

		expect(
			await applyModemConfig({ ...SAVED_MSG, roaming: false }, spy.deps),
		).toEqual({ ok: false, reason: "write_failed" });
		expect(spy.disconnected).toEqual([]);
	});

	test("the hold is not even read when nothing changed", async () => {
		let asked = 0;
		const spy = spyDeps("held", {
			readConnectionHold: async () => {
				asked += 1;
				return "held";
			},
		});

		await applyModemConfig(SAVED_MSG, spy.deps);
		expect(asked).toBe(0);
	});
});

/** What the status poll last read for the modem (`registered`: on the network, no bearer). */
function seedStatus(connection: string): void {
	const modem = getModems()[2];
	if (modem) {
		modem.status = {
			connection,
			network_type: "4g",
			signal: 60,
			roaming: false,
		};
	}
}

describe("the save dials what it took down, and reports the dial", () => {
	beforeEach(seedModem);

	test("a change on a connected modem is taken down and dialled, in that order", async () => {
		const spy = spyDeps("held");

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "down", "up"]);
		expect(spy.dialled).toEqual(["11ab26e2"]);
	});

	test("a dial that fails is reported: saved, not reconnected, disconnected", async () => {
		const spy = spyDeps("held", { connect: async () => false });

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "wrong.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: false, disconnected: true });
		expect(spy.disconnected).toEqual(["11ab26e2"]);
		// The settings landed: the dialog shows them, and saving again retries.
		expect(getModems()[2]?.config?.apn).toBe("wrong.apn");
	});

	test("the dial comes after the network type is written", async () => {
		const spy = spyDeps("held");
		const modem = getModems()[2];
		if (modem) modem.network_type.active = "3g";

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "down", "mode", "up"]);
	});

	test("a refused network type still gets the bearer dialled again", async () => {
		const spy = spyDeps("held", { setNetworkTypes: async () => false });
		const modem = getModems()[2];
		if (modem) modem.network_type.active = "3g";

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: false, reason: "write_failed" });
		expect(spy.dialled).toEqual(["11ab26e2"]);
	});

	test("an untouched save on a connected modem dials nothing", async () => {
		seedStatus("connected");
		const spy = spyDeps("held", readNow("up", false));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(spy.journal).toEqual(["write"]);
	});

	test("a write that failed dials nothing", async () => {
		seedStatus("registered");
		const spy = spyDeps("blocked", {
			...readNow("idle", true),
			writeConnection: async () => false,
		});

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: false, reason: "write_failed" });
		expect(spy.dialled).toEqual([]);
	});
});

describe("a save on a registered modem whose profile is down dials it", () => {
	beforeEach(seedModem);

	test("a change is dialled with nothing taken down first", async () => {
		const spy = spyDeps("blocked", readNow("idle", true));

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "up"]);
	});

	test("saving again unchanged is the retry", async () => {
		const spy = spyDeps("blocked", readNow("idle", true));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(spy.journal).toEqual(["write", "up"]);
	});

	test("the retry that fails says so again", async () => {
		const spy = spyDeps("blocked", {
			...readNow("idle", true),
			connect: async () => false,
		});

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
			disconnected: true,
		});
	});

	test("a profile NetworkManager is activating is left to it, and its dial is waited for", async () => {
		const spy = spyDeps("held", readNow("changing", true));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		// An Up here would restart the activation NetworkManager is running.
		expect(spy.dialled).toEqual([]);
		expect(spy.journal).toEqual(["write", "watch"]);
	});

	test("a dial by NetworkManager that fails is reported like the save's own", async () => {
		// Without this the save answered "saved" with nothing else, the dialog
		// closed on the settings echo, and the modem stayed off unnoticed.
		const spy = spyDeps("held", {
			...readNow("changing", true),
			watch: async () => false,
		});

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
			disconnected: true,
		});
		expect(spy.dialled).toEqual([]);
	});

	test("a watched dial whose state cannot be read claims nothing", async () => {
		const spy = spyDeps("held", {
			...readNow("changing", true),
			watch: async () => undefined,
		});

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
	});

	test("the dial NetworkManager starts on the changed profile wins: watched, not replaced", async () => {
		// The profile is idle when the tear-down is decided, so nothing is taken
		// down. NetworkManager then dials the profile it was just handed. The
		// save reads the profile again right before its own dial and finds that.
		const spy = spyDeps("idle", readNow("changing", true));

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "watch"]);
	});

	test("the profile is read after the network type is written, right before the dial", async () => {
		const order: string[] = [];
		const spy = spyDeps("blocked", {
			readActivation: async () => {
				order.push("profile");
				return "idle";
			},
			readRegistered: async () => {
				order.push("modem");
				return true;
			},
			setNetworkTypes: async () => {
				order.push("mode");
				return true;
			},
			connect: async () => {
				order.push("up");
				return true;
			},
		});
		const modem = getModems()[2];
		if (modem) modem.network_type.active = "3g";

		await applyModemConfig(SAVED_MSG, spy.deps);
		// The profile is read again after the modem: that read takes time, and
		// the Up must follow a read of the profile directly.
		expect(order).toEqual(["mode", "profile", "modem", "profile", "up"]);
	});

	test("a dial NetworkManager started while the modem was asked is watched, not replaced", async () => {
		const states: ProfileActivation[] = ["idle", "changing"];
		const spy = spyDeps("blocked", {
			readActivation: async () => states.shift() ?? "changing",
			readRegistered: async () => true,
		});

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(spy.journal).toEqual(["write", "watch"]);
		expect(states).toEqual([]);
	});

	test("a profile that came up while the modem was asked is reported without an Up", async () => {
		const states: ProfileActivation[] = ["idle", "up"];
		const spy = spyDeps("blocked", {
			readActivation: async () => states.shift() ?? "up",
			readRegistered: async () => true,
		});

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(spy.dialled).toEqual([]);
	});

	test("a profile that cannot be read after the modem was asked is not dialled", async () => {
		const states: ProfileActivation[] = ["idle", "unknown"];
		const spy = spyDeps("blocked", {
			readActivation: async () => states.shift() ?? "unknown",
			readRegistered: async () => true,
		});

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(spy.journal).toEqual(["write"]);
	});

	test("a profile whose state cannot be read is no evidence of an idle one", async () => {
		const spy = spyDeps("unknown", readNow("unknown", true));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(spy.dialled).toEqual([]);
		expect(spy.watched).toEqual([]);
	});

	test("a modem that is not registered is not dialled", async () => {
		const spy = spyDeps("blocked", readNow("idle", false));

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: false });
		expect(spy.dialled).toEqual([]);
	});

	test("a registration that cannot be read dials nothing", async () => {
		const spy = spyDeps("blocked", readNow("idle", undefined));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(spy.dialled).toEqual([]);
	});

	test("the modem is asked only about a profile that read idle", async () => {
		for (const state of ["up", "changing", "unknown"] as const) {
			seedModem();
			let asked = 0;
			const spy = spyDeps("held", {
				readActivation: async () => state,
				readRegistered: async () => {
					asked += 1;
					return true;
				},
			});

			await applyModemConfig(SAVED_MSG, spy.deps);
			expect(asked).toBe(0);
			expect(spy.dialled).toEqual([]);
		}
	});
});

describe("the dial is decided on what is read now, never on the status row", () => {
	beforeEach(seedModem);

	test("a row that still shows the modem connected does not skip a needed dial", async () => {
		// The connection dropped after the last poll: the row is up to half a
		// minute behind, the profile is idle and the modem is registered.
		seedStatus("connected");
		const spy = spyDeps("blocked", readNow("idle", true));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(spy.journal).toEqual(["write", "up"]);
	});

	test("a row that still shows the modem connected does not hide a dial that is failing", async () => {
		seedStatus("connected");
		const spy = spyDeps("held", {
			...readNow("changing", true),
			watch: async () => false,
		});

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
			disconnected: true,
		});
	});

	test("a row that still shows the modem registered does not dial one that lost its registration", async () => {
		seedStatus("registered");
		const spy = spyDeps("blocked", readNow("idle", false));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(spy.dialled).toEqual([]);
	});

	test("a row that shows the modem searching does not skip the dial of one that has registered", async () => {
		seedStatus("searching");
		const spy = spyDeps("blocked", readNow("idle", true));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
		expect(spy.dialled).toEqual(["11ab26e2"]);
	});

	test("a modem with no row yet is decided the same way", async () => {
		const spy = spyDeps("blocked", readNow("idle", true));

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: true,
		});
	});
});

describe("the take-down is decided from the profile as it was before the write", () => {
	beforeEach(seedModem);

	test("the dial NetworkManager starts on the written profile is watched, not taken down", async () => {
		// Idle before the write and free to autoconnect: NetworkManager dials it
		// from the new values the moment they are written. That dial already
		// applies the change, so there is nothing to take down for it.
		const spy = spyDeps("idle", readNow("changing", true));

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "watch"]);
		expect(spy.holdReads).toEqual(["before-write"]);
	});

	test("that dial failing is reported, and still nothing is taken down", async () => {
		const spy = spyDeps("idle", {
			...readNow("changing", true),
			watch: async () => false,
		});

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: false, disconnected: true });
		expect(spy.disconnected).toEqual([]);
		expect(spy.dialled).toEqual([]);
	});

	test("a dial that starts while the writer prepares is taken down and dialled again", async () => {
		// NetworkManager dials the idle profile from its OLD values while the
		// writer still reads and records ahead of the write. That dial does not
		// carry the change, so it must read as held, be taken down and be
		// dialled again with the new values.
		let dialling = false;
		const spy = spyDeps("idle", {
			writeConnection: async (_uuid, _config, _carrier, beforeWrite) => {
				dialling = true;
				await beforeWrite?.();
				return true;
			},
			readConnectionHold: async () => (dialling ? "held" : "idle"),
		});

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["down", "up"]);
	});

	test("a writer that does not call back leaves the hold to a read after the write", async () => {
		let wrote = false;
		const reads: string[] = [];
		const spy = spyDeps("idle", {
			writeConnection: async () => {
				wrote = true;
				return true;
			},
			readConnectionHold: async () => {
				reads.push(wrote ? "after-write" : "before-write");
				return "held";
			},
		});

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(reads).toEqual(["after-write"]);
		expect(spy.journal).toEqual(["down", "up"]);
	});

	test("a profile held before the write is taken down after it and dialled once", async () => {
		const spy = spyDeps("held");

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "down", "up"]);
		expect(spy.holdReads).toEqual(["before-write"]);
	});

	test("a blocked profile is dialled by the save with nothing taken down", async () => {
		const spy = spyDeps("blocked", readNow("idle", true));

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "up"]);
		expect(spy.holdReads).toEqual(["before-write"]);
	});

	test("a hold that cannot be read before the write still reconnects", async () => {
		const spy = spyDeps("unknown");

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "down", "up"]);
		expect(spy.holdReads).toEqual(["before-write"]);
	});

	test("a write that failed takes nothing down, whatever the hold read", async () => {
		const spy = spyDeps("held", { writeConnection: async () => false });

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: false, reason: "write_failed" });
		expect(spy.disconnected).toEqual([]);
		expect(spy.dialled).toEqual([]);
	});

	test("a save that also changes the network type has the profile down before the mode command", async () => {
		// The mode command must not land in the middle of a dial, so here the
		// hold is read once the write has landed and a dial NetworkManager
		// started from it is taken down first.
		const spy = spyDeps("idle");
		const modem = getModems()[2];
		if (modem) modem.network_type.active = "3g";

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "down", "mode", "up"]);
		expect(spy.holdReads).toEqual(["after-write"]);
	});

	test("a blocked profile is not taken down for a network type change: mode, then the save's dial", async () => {
		const spy = spyDeps("blocked", readNow("idle", true));
		const modem = getModems()[2];
		if (modem) modem.network_type.active = "3g";

		expect(
			await applyModemConfig({ ...SAVED_MSG, apn: "other.apn" }, spy.deps),
		).toEqual({ ok: true, reconnected: true });
		expect(spy.journal).toEqual(["write", "mode", "up"]);
		expect(spy.holdReads).toEqual(["after-write"]);
		expect(spy.disconnected).toEqual([]);
	});
});

describe("the network-type half is unchanged by the reconnect gate", () => {
	beforeEach(seedModem);

	test("an unchanged network type is never re-applied", async () => {
		const spy = spyDeps("held");

		await applyModemConfig(SAVED_MSG, spy.deps);
		expect(spy.modes).toEqual([]);
	});

	test("a changed network type still applies, with no bearer teardown of its own", async () => {
		// `--set-allowed-modes` is mmcli's own path and has always been guarded
		// separately; it must not start depending on the connect-time diff.
		const spy = spyDeps("idle");
		const modem = getModems()[2];
		if (modem) modem.network_type.active = "3g";

		expect(await applyModemConfig(SAVED_MSG, spy.deps)).toEqual({
			ok: true,
			reconnected: false,
		});
		expect(spy.modes).toEqual(["2:3g|4g:4g"]);
		expect(spy.disconnected).toEqual([]);
		expect(getModems()[2]?.network_type.active).toBe("4g3g");
	});
});
