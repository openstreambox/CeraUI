import { describe, expect, test } from "bun:test";

import {
	ATTACH_DEADLINE_MS,
	ATTACH_REGISTER_WAIT_MS,
	ATTACH_STEP_MS,
	type AttachApnDeps,
	type AttachApnRead,
	type AttachPlan,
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
		readonly autoconnect?: "yes" | "no" | "fails";
		readonly profileApn?: string | undefined;
		readonly set?: boolean | "throws";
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
				if (opts.autoconnect === "fails") throw new Error("device read failed");
				return (opts.autoconnect ?? "yes") === "yes";
			},
			releaseAutoconnect: async (port) => {
				journal.push(`release:${port}`);
			},
			setAttachProfile: async (_device, apn, family, timeoutMs) => {
				journal.push(`set:${apn}:${family}:${timeoutMs}`);
				clock.t += opts.setTakesMs ?? 0;
				if (opts.set === "throws") throw new Error("write failed");
				return opts.set ?? true;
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

const AT = { takenDown: false, deadlineAt: ATTACH_DEADLINE_MS };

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
			expect(await prepareAttachApn(2, true, deps)).toEqual({
				kind: "plan",
				device: 2,
				state,
				family: "ipv4",
				heldPort: "ttyUSB7",
			});
			expect(journal).toEqual(["read", "hold:ttyUSB7"]);
		}
	});

	test("a device whose autoconnect was off already, or could not be set, is not given back", async () => {
		for (const autoconnect of ["no", "fails"] as const) {
			const { deps, journal } = fake({ autoconnect });
			const got = await prepareAttachApn(2, true, deps);
			expect(got).toEqual({
				kind: "plan",
				device: 2,
				state: "searching",
				family: "ipv4",
			});
			await releaseAttachHold(got, deps);
			expect(journal).toEqual(["read", "hold:ttyUSB7"]);
		}
	});

	test("no primary port, or one that is no device name, takes no hold", async () => {
		for (const primaryPort of [undefined, "", "tty USB7", "../x"]) {
			const { deps, journal } = fake({ first: { ...FM350, primaryPort } });
			const got = await prepareAttachApn(2, true, deps);
			expect(got?.kind).toBe("plan");
			expect(got && "heldPort" in got).toBe(false);
			expect(journal).toEqual(["read"]);
		}
	});

	test("the held device is given back once", async () => {
		const { deps, journal } = fake();
		const got = await prepareAttachApn(2, true, deps);
		await releaseAttachHold(got, deps);
		expect(journal).toEqual(["read", "hold:ttyUSB7", "release:ttyUSB7"]);
	});

	test("another model, or a state no attach APN changes, is left alone", async () => {
		const other = fake({ first: { ...FM350, model: "RM520N-GL" } });
		expect(await prepareAttachApn(2, false, other.deps)).toBeUndefined();
		expect(other.journal).toEqual(["read"]);
		for (const state of ["disabled", "enabling", "locked", "failed"]) {
			const { deps, journal } = fake({ states: [state] });
			expect(await prepareAttachApn(2, true, deps)).toBeUndefined();
			expect(journal).toEqual(["read"]);
		}
	});

	test("an FM350 row whose modem could not be read is reported, another row is not", async () => {
		const row = fake({ first: undefined });
		expect(await prepareAttachApn(2, true, row.deps)).toEqual({
			kind: "unread",
		});
		const unnamed = fake({ first: undefined });
		expect(await prepareAttachApn(2, false, unnamed.deps)).toBeUndefined();
	});

	test("an ip type ModemManager did not report is written as ipv4", async () => {
		for (const family of [undefined, "--", "ipv4v6"]) {
			const { deps } = fake({ first: { ...FM350, family } });
			const got = await prepareAttachApn(2, true, deps);
			expect(got?.kind === "plan" && got.family).toBe(
				family === "ipv4v6" ? "ipv4v6" : "ipv4",
			);
		}
	});
});

describe("the attach write after the profile write", () => {
	test("writes profile 0 and waits for the registration", async () => {
		const { deps, journal } = fake({ states: ["searching", "registered"] });
		expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
			ok: true,
		});
		expect(journal).toEqual([
			"profile",
			`set:internet:ipv4:${ATTACH_STEP_MS.set}`,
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
		).toEqual({ ok: true });
		expect(journal[1]).toBe(`set:internet:ipv4:${ATTACH_STEP_MS.set}`);
	});

	test("a registered modem gets the write too: its next dial needs the same APN", async () => {
		const { deps, journal } = fake({ states: ["registered"] });
		expect(await repairAttachApn(plan("registered"), "c", AT, deps)).toEqual({
			ok: true,
		});
		expect(journal).toEqual([
			"profile",
			`set:internet:ipv4:${ATTACH_STEP_MS.set}`,
			"read",
		]);
	});

	test("no APN to write: a registered modem dials as before, a searching one is reported", async () => {
		for (const apn of ["", "inter net", "a,ip-type=ipv6"]) {
			const registered = fake({ profileApn: apn });
			expect(
				await repairAttachApn(plan("registered"), "c", AT, registered.deps),
			).toBeUndefined();
			for (const state of ["searching", "enabled"]) {
				const { deps, journal } = fake({ profileApn: apn });
				expect(await repairAttachApn(plan(state), "c", AT, deps)).toEqual({
					ok: false,
					step: "apn",
				});
				expect(journal).toEqual(["profile"]);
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
	});

	test("the write gets what is left of the save's time, and is not started on too little", async () => {
		const clock = { t: ATTACH_DEADLINE_MS - 20_000 };
		const short = fake({ clock, states: ["registered"] });
		await repairAttachApn(plan("searching"), "c", AT, short.deps);
		expect(short.journal[1]).toBe("set:internet:ipv4:20000");

		const none = fake({
			clock: { t: ATTACH_DEADLINE_MS - ATTACH_STEP_MS.setMin + 1 },
		});
		expect(
			await repairAttachApn(plan("searching"), "c", AT, none.deps),
		).toEqual({ ok: false, step: "time" });
		expect(none.journal).toEqual(["profile"]);
	});

	test("a write that failed, threw or got no answer is a set failure, with no wait", async () => {
		for (const set of [false, "throws"] as const) {
			const { deps, journal } = fake({ set });
			expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
				ok: false,
				step: "set",
			});
			expect(journal).toEqual([
				"profile",
				`set:internet:ipv4:${ATTACH_STEP_MS.set}`,
			]);
		}
	});

	test("still not registered when the wait is over is a register failure", async () => {
		const { deps, journal } = fake({ states: ["searching"] });
		expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
			ok: false,
			step: "register",
		});
		expect(journal.filter((step) => step === "read").length).toBe(
			ATTACH_REGISTER_WAIT_MS / 1000,
		);
	});

	test("the wait ends with the save's time, after a long write", async () => {
		const clock = { t: 0 };
		const { deps, journal } = fake({
			clock,
			states: ["searching"],
			setTakesMs: ATTACH_DEADLINE_MS - 3000,
		});
		expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
			ok: false,
			step: "register",
		});
		expect(journal.filter((step) => step === "read").length).toBe(3);
		expect(clock.t).toBe(ATTACH_DEADLINE_MS);
	});

	test("a write that used up the save's time is not waited on", async () => {
		const clock = { t: 0 };
		const { deps, journal } = fake({
			clock,
			setTakesMs: ATTACH_DEADLINE_MS,
		});
		expect(await repairAttachApn(plan("searching"), "c", AT, deps)).toEqual({
			ok: false,
			step: "register",
		});
		expect(journal).not.toContain("read");
	});

	test("the ip type goes with the write", async () => {
		const { deps, journal } = fake({ states: ["registered"] });
		await repairAttachApn(
			plan("searching", { family: "ipv4v6" }),
			"c",
			AT,
			deps,
		);
		expect(journal[1]).toBe(`set:internet:ipv4v6:${ATTACH_STEP_MS.set}`);
	});

	test("only the write and the registration steps lead to a restart", () => {
		expect([...RESTART_STEPS].sort()).toEqual(["register", "set"]);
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
