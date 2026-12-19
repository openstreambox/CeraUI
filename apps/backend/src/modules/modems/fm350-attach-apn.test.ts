import { describe, expect, test } from "bun:test";

import {
	ATTACH_DEADLINE_MS,
	ATTACH_PREPARE_MIN_MS,
	ATTACH_REGISTER_WAIT_MS,
	ATTACH_STEP_MS,
	type AttachApnDeps,
	type AttachApnRead,
	type AttachPlan,
	type AttachSetResult,
	type AutoconnectHold,
	attachRestartStillIdle,
	prepareAttachApn,
	RESTART_STEPS,
	releaseAttachHold,
	repairAttachApn,
	waitForRegistration,
} from "./fm350-attach-apn.ts";

const FM350: AttachApnRead = {
	model: "FM350-GL",
	state: "searching",
	family: "ipv4",
	primaryPort: "ttyUSB7",
};

/**
 * The modem and NetworkManager as a save sees them. `states` is what each
 * read of the modem sees, the last one kept; `first` replaces the first read.
 */
function fake(
	opts: {
		readonly states?: ReadonlyArray<string | undefined>;
		readonly first?: AttachApnRead | undefined;
		readonly hold?: AutoconnectHold | "throws";
		readonly released?: boolean | "throws";
		readonly profileApn?: string | undefined;
		readonly set?: AttachSetResult | "throws";
		readonly setTakesMs?: number;
		readonly clock?: { t: number };
	} = {},
): { deps: AttachApnDeps; journal: string[] } {
	const journal: string[] = [];
	const states = opts.states ?? ["searching"];
	const clock = opts.clock ?? { t: 0 };
	let reads = 0;
	return {
		journal,
		deps: {
			read: async () => {
				journal.push("read");
				if ("first" in opts && reads === 0) {
					reads++;
					return opts.first;
				}
				const state = states[Math.min(reads++, states.length - 1)];
				return state === undefined ? undefined : { ...FM350, state };
			},
			profileApn: async () => {
				journal.push("profile");
				return "profileApn" in opts ? opts.profileApn : "internet";
			},
			holdAutoconnect: async (port) => {
				journal.push(`hold:${port}`);
				if (opts.hold === "throws") throw new Error("device read failed");
				return opts.hold ?? "held";
			},
			releaseAutoconnect: async (port) => {
				journal.push(`release:${port}`);
				if (opts.released === "throws") throw new Error("device set failed");
				return opts.released ?? true;
			},
			setAttachProfile: async (_device, apn, family, timeoutMs) => {
				journal.push(`set:${apn}:${family}:${timeoutMs}`);
				clock.t += opts.setTakesMs ?? 0;
				if (opts.set === "throws") throw new Error("write failed");
				return opts.set ?? "ok";
			},
			sleep: async (ms) => {
				journal.push(`sleep:${ms}`);
				clock.t += ms;
			},
			now: () => clock.t,
		},
	};
}

const plan = (state: string, extra: Partial<AttachPlan> = {}): AttachPlan =>
	({
		kind: "plan",
		device: 2,
		state,
		family: "ipv4",
		...extra,
	}) as AttachPlan;

const AT = {
	takenDown: false,
	apnChanged: true,
	deadlineAt: ATTACH_DEADLINE_MS,
	confirmsModem: () => true,
};
const SET = `set:internet:ipv4:${ATTACH_STEP_MS.set}`;

describe("what a save reads and holds before its profile write", () => {
	test("an FM350 ModemManager takes the write on: its device autoconnect is held", async () => {
		for (const state of [
			"enabled",
			"searching",
			"registered",
			"connected",
			"connecting",
		]) {
			const { deps, journal } = fake({ states: [state] });
			expect(await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, deps)).toEqual(
				{
					kind: "plan",
					device: 2,
					state,
					family: "ipv4",
					heldPort: "ttyUSB7",
				},
			);
			expect(journal).toEqual(["read", "hold:ttyUSB7"]);
		}
	});

	test("a device whose autoconnect was off already is not given back", async () => {
		const { deps, journal } = fake({ hold: "none" });
		const got = await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, deps);
		expect(got).toEqual({
			kind: "plan",
			device: 2,
			state: "searching",
			family: "ipv4",
		});
		expect(await releaseAttachHold(got, deps)).toBe(true);
		expect(journal).toEqual(["read", "hold:ttyUSB7"]);
	});

	test("a hold that could not be confirmed, or failed, is given back all the same", async () => {
		for (const hold of ["unconfirmed", "throws"] as const) {
			const { deps, journal } = fake({ hold });
			const got = await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, deps);
			expect(got?.kind === "plan" && got.heldPort).toBe("ttyUSB7");
			await releaseAttachHold(got, deps);
			expect(journal).toEqual(["read", "hold:ttyUSB7", "release:ttyUSB7"]);
		}
	});

	test("no primary port, or one that is no device name, takes no hold", async () => {
		for (const primaryPort of [undefined, "", "tty USB7", "../x"]) {
			const { deps, journal } = fake({ first: { ...FM350, primaryPort } });
			const got = await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, deps);
			expect(got?.kind).toBe("plan");
			expect(got && "heldPort" in got).toBe(false);
			expect(journal).toEqual(["read"]);
		}
	});

	test("the held device is given back once, and a release not read back is reported", async () => {
		const { deps, journal } = fake();
		const got = await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, deps);
		expect(await releaseAttachHold(got, deps)).toBe(true);
		expect(journal).toEqual(["read", "hold:ttyUSB7", "release:ttyUSB7"]);
		for (const released of [false, "throws"] as const) {
			const lost = fake({ released });
			const held = await prepareAttachApn(
				2,
				true,
				ATTACH_DEADLINE_MS,
				lost.deps,
			);
			expect(await releaseAttachHold(held, lost.deps)).toBe(false);
		}
	});

	test("another model, or a state no attach APN changes, is left alone", async () => {
		const other = fake({ first: { ...FM350, model: "RM520N-GL" } });
		expect(
			await prepareAttachApn(2, false, ATTACH_DEADLINE_MS, other.deps),
		).toBeUndefined();
		expect(other.journal).toEqual(["read"]);
		for (const state of ["disabled", "enabling", "locked", "failed"]) {
			const { deps, journal } = fake({ states: [state] });
			expect(
				await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, deps),
			).toBeUndefined();
			expect(journal).toEqual(["read"]);
		}
	});

	test("an FM350 row whose modem could not be read is reported, another row is not", async () => {
		const row = fake({ first: undefined });
		expect(
			await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, row.deps),
		).toEqual({ kind: "unread" });
		const unnamed = fake({ first: undefined });
		expect(
			await prepareAttachApn(2, false, ATTACH_DEADLINE_MS, unnamed.deps),
		).toBeUndefined();
	});

	test("a save without the time for the whole attach part reads and holds nothing", async () => {
		const clock = { t: ATTACH_DEADLINE_MS - ATTACH_PREPARE_MIN_MS + 1 };
		const row = fake({ clock });
		const got = await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, row.deps);
		expect(got).toEqual({ kind: "late" });
		expect(row.journal).toEqual([]);
		expect(await repairAttachApn(got as AttachPlan, "c", AT, row.deps)).toEqual(
			{
				ok: false,
				step: "time",
			},
		);
		expect(await releaseAttachHold(got, row.deps)).toBe(true);
		expect(row.journal).toEqual([]);
		const unnamed = fake({ clock });
		expect(
			await prepareAttachApn(2, false, ATTACH_DEADLINE_MS, unnamed.deps),
		).toBeUndefined();
	});

	test("an ip type ModemManager did not report is written as ipv4", async () => {
		for (const family of [undefined, "--", "ipv4v6"]) {
			const { deps } = fake({ first: { ...FM350, family } });
			const got = await prepareAttachApn(2, true, ATTACH_DEADLINE_MS, deps);
			expect(got?.kind === "plan" && got.family).toBe(
				family === "ipv4v6" ? "ipv4v6" : "ipv4",
			);
		}
	});
});

describe("the attach write after the profile write", () => {
	test("reads the modem again, writes profile 0 and waits for the registration", async () => {
		const { deps, journal } = fake({
			states: ["searching", "searching", "registered"],
		});
		expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
			ok: true,
			registered: true,
		});
		expect(journal).toEqual([
			"profile",
			"read",
			SET,
			"read",
			"sleep:1000",
			"read",
		]);
	});

	test("a modem that was up and was not taken down has nothing to repair", async () => {
		for (const state of ["connected", "connecting"]) {
			const { deps, journal } = fake();
			expect(await repairAttachApn(plan(state), "c", AT, deps)).toBeUndefined();
			expect(journal).toEqual([]);
		}
	});

	test("a modem the save took down is written as well", async () => {
		const { deps, journal } = fake({ states: ["registered"] });
		expect(
			await repairAttachApn(
				plan("connected"),
				"c",
				{ ...AT, takenDown: true },
				deps,
			),
		).toEqual({ ok: true, registered: true });
		expect(journal.slice(0, 3)).toEqual(["profile", "read", SET]);
	});

	test("a last read that does not prove the save's own modem writes nothing, whatever its state", async () => {
		const own = {
			"modem.generic.device-identifier": "own",
			"modem.generic.ports": ["eth1 (net)"],
		};
		for (const state of ["searching", "registered", "connected"]) {
			for (const identity of [
				{ ...own, "modem.generic.device-identifier": "other" },
				undefined,
			]) {
				const { deps, journal } = fake();
				const read = async () => {
					journal.push("read");
					return { ...FM350, state, identity };
				};
				expect(
					await repairAttachApn(
						plan("searching"),
						"c",
						{
							...AT,
							confirmsModem: (now) =>
								now["modem.generic.device-identifier"] === "own",
						},
						{ ...deps, read },
					),
				).toEqual({ ok: false, step: "identity" });
				expect(journal).toEqual(["profile", "read"]);
			}
		}
		expect(RESTART_STEPS.has("identity")).toBe(false);
	});

	test("a modem shown connecting or connected right before the write is busy: nothing written", async () => {
		for (const state of ["connecting", "connected", "disabling", "enabling"]) {
			const { deps, journal } = fake({ states: [state] });
			expect(
				await repairAttachApn(
					plan("connected"),
					"c",
					{ ...AT, takenDown: true },
					deps,
				),
			).toEqual({ ok: false, step: "busy" });
			expect(journal).toEqual(["profile", "read"]);
		}
	});

	test("a registered modem gets the write when the save changed the APN", async () => {
		const { deps, journal } = fake({ states: ["registered"] });
		expect(await repairAttachApn(plan("registered"), "c", AT, deps)).toEqual({
			ok: true,
			registered: true,
		});
		expect(journal).toEqual(["profile", "read", SET, "read"]);
	});

	test("a save that changed no APN writes only to a modem off the network", async () => {
		const unchanged = { ...AT, apnChanged: false };
		const registered = fake({ states: ["registered"] });
		expect(
			await repairAttachApn(
				plan("registered"),
				"c",
				unchanged,
				registered.deps,
			),
		).toBeUndefined();
		expect(registered.journal).toEqual([]);
		const takenDown = fake({ states: ["registered"] });
		expect(
			await repairAttachApn(
				plan("connected"),
				"c",
				{ ...unchanged, takenDown: true },
				takenDown.deps,
			),
		).toBeUndefined();
		expect(takenDown.journal).toEqual(["profile", "read"]);
		for (const state of ["searching", "enabled"]) {
			const off = fake({ states: [state, state, "registered"] });
			expect(
				await repairAttachApn(plan(state), "c", unchanged, off.deps),
			).toEqual({ ok: true, registered: true });
			expect(off.journal).toContain(SET);
		}
	});

	test("no APN to write: a registered modem dials as before, one off the network is reported", async () => {
		for (const apn of ["", "inter net", "a,ip-type=ipv6"]) {
			const registered = fake({ profileApn: apn, states: ["registered"] });
			expect(
				await repairAttachApn(plan("registered"), "c", AT, registered.deps),
			).toBeUndefined();
			for (const state of ["searching", "enabled"]) {
				const { deps, journal } = fake({ profileApn: apn, states: [state] });
				expect(await repairAttachApn(plan(state), "c", AT, deps)).toEqual({
					ok: false,
					step: "apn",
				});
				expect(journal).toEqual(["profile", "read"]);
			}
		}
	});

	test("an unread modem or profile writes nothing", async () => {
		const unread = fake();
		expect(
			await repairAttachApn({ kind: "unread" }, "c", AT, unread.deps),
		).toEqual({ ok: false, step: "read" });
		expect(unread.journal).toEqual([]);
		const profile = fake({ profileApn: undefined });
		expect(
			await repairAttachApn(plan("searching"), "c", AT, profile.deps),
		).toEqual({ ok: false, step: "read" });
		expect(profile.journal).toEqual(["profile"]);
		const again = fake({ states: [undefined] });
		expect(
			await repairAttachApn(plan("searching"), "c", AT, again.deps),
		).toEqual({ ok: false, step: "read" });
		expect(again.journal).toEqual(["profile", "read"]);
	});

	test("the write always gets its full time, and is not started without it and the least wait", async () => {
		const enough = fake({
			clock: {
				t: ATTACH_DEADLINE_MS - ATTACH_STEP_MS.set - ATTACH_STEP_MS.registerMin,
			},
			states: ["searching", "searching", "registered"],
		});
		await repairAttachApn(plan("searching"), "c", AT, enough.deps);
		expect(enough.journal[2]).toBe(SET);

		const none = fake({
			clock: {
				t:
					ATTACH_DEADLINE_MS -
					ATTACH_STEP_MS.set -
					ATTACH_STEP_MS.registerMin +
					1,
			},
		});
		expect(
			await repairAttachApn(plan("searching"), "c", AT, none.deps),
		).toEqual({ ok: false, step: "time" });
		expect(none.journal).toEqual(["profile", "read"]);
	});

	test("a refused or failed write is reported as refused, with no wait and no restart", async () => {
		for (const set of ["refused", "throws"] as const) {
			const { deps, journal } = fake({ set });
			expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
				ok: false,
				step: "refused",
			});
			expect(journal).toEqual(["profile", "read", SET]);
		}
		expect(RESTART_STEPS.has("refused")).toBe(false);
	});

	test("a write with no answer, or still detached, restarts only a modem read as idle after it", async () => {
		for (const set of ["silent", "detached"] as const) {
			for (const after of ["enabled", "searching", "registered"]) {
				const { deps, journal } = fake({ set, states: ["searching", after] });
				expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual(
					{ ok: false, step: set },
				);
				expect(journal).toEqual(["profile", "read", SET, "read"]);
			}
			for (const after of ["connecting", "connected", "disabled"]) {
				const { deps } = fake({ set, states: ["searching", after] });
				expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual(
					{ ok: false, step: "busy" },
				);
			}
			// Not read: nothing restarts on a guess.
			const { deps } = fake({ set, states: ["searching", undefined] });
			const result = await repairAttachApn(plan("searching"), "c", AT, deps);
			expect(result).toEqual({ ok: false, step: "read" });
			expect(RESTART_STEPS.has("read")).toBe(false);
		}
	});

	test("right before a restart, only a modem read as idle is restarted", async () => {
		for (const state of ["enabled", "searching", "registered"]) {
			const { deps } = fake({ states: [state] });
			expect(await attachRestartStillIdle(2, deps)).toBe(true);
		}
		for (const state of ["connecting", "connected", "enabling", undefined]) {
			const { deps } = fake({ states: [state] });
			expect(await attachRestartStillIdle(2, deps)).toBe(false);
		}
		const { deps } = fake();
		const throwing = {
			read: async () => {
				throw new Error("read failed");
			},
		};
		expect(await attachRestartStillIdle(2, { ...deps, ...throwing })).toBe(
			false,
		);
	});

	test("a confirmed attach that ModemManager does not show registered in time is no failure", async () => {
		const { deps, journal } = fake({ states: ["searching"] });
		expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
			ok: true,
			registered: false,
		});
		expect(journal.filter((step) => step === "read").length).toBe(
			1 + ATTACH_REGISTER_WAIT_MS / 1000,
		);
	});

	test("the wait ends with the save's time, and never gets less than its least", async () => {
		const clock = { t: 0 };
		const { deps } = fake({
			clock,
			states: ["searching"],
			setTakesMs: ATTACH_DEADLINE_MS - 3000,
		});
		expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
			ok: true,
			registered: false,
		});
		expect(clock.t).toBe(
			ATTACH_DEADLINE_MS - 3000 + ATTACH_STEP_MS.registerMin,
		);
	});

	test("the ip type goes with the write", async () => {
		const { deps, journal } = fake({ states: ["registered"] });
		await repairAttachApn(
			plan("searching", { family: "ipv4v6" }),
			"c",
			AT,
			deps,
		);
		expect(journal[2]).toBe(`set:internet:ipv4v6:${ATTACH_STEP_MS.set}`);
	});

	test("only a write with no answer or a module still detached leads to a restart", () => {
		expect([...RESTART_STEPS].sort()).toEqual(["detached", "silent"]);
	});
});

describe("waiting for the registration", () => {
	test("a connected or connecting modem counts as attached", async () => {
		for (const state of ["registered", "connected", "connecting"]) {
			const { deps } = fake({ states: [state] });
			expect(await waitForRegistration(2, 5000, deps)).toBe(true);
		}
	});

	test("an unread modem is read again until the wait is over", async () => {
		const { deps, journal } = fake({
			states: [undefined, undefined, "registered"],
		});
		expect(await waitForRegistration(2, 5000, deps)).toBe(true);
		expect(journal.filter((step) => step === "read").length).toBe(3);
	});

	test("no read starts once the wait is over", async () => {
		const clock = { t: 0 };
		const { deps, journal } = fake({ clock, states: ["searching"] });
		expect(await waitForRegistration(2, 2500, deps)).toBe(false);
		expect(journal).toEqual([
			"read",
			"sleep:1000",
			"read",
			"sleep:1000",
			"read",
			"sleep:500",
		]);
		expect(clock.t).toBe(2500);
	});
});
