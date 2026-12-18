import { describe, expect, test } from "bun:test";

import {
	ATTACH_DEADLINE_MS,
	ATTACH_REWRITE_MAX_MS,
	ATTACH_STEP_MS,
	type AttachApnDeps,
	type AttachApnRead,
	repairAttachApn,
	rewriteAttachApn,
	waitForRegistration,
} from "./fm350-attach-apn.ts";

const LOCKED: AttachApnRead = {
	model: "FM350-GL",
	state: "searching",
	family: "ipv4",
};

/**
 * The steps as `mmcli` answers them: each named in `fail` fails once, in
 * order. `states` is what each read of the modem sees, the last one kept.
 */
function steps(
	opts: {
		readonly fail?: ReadonlyArray<string>;
		readonly states?: ReadonlyArray<string | undefined>;
		readonly read?: AttachApnRead | undefined;
		readonly profileApn?: string | undefined;
		readonly clock?: { t: number };
	} = {},
): { deps: AttachApnDeps; journal: string[] } {
	const journal: string[] = [];
	const failing = [...(opts.fail ?? [])];
	const states = opts.states ?? ["searching"];
	const clock = opts.clock ?? { t: 0 };
	let reads = 0;
	const failed = (name: string): boolean => {
		const at = failing.indexOf(name);
		if (at === -1) return false;
		failing.splice(at, 1);
		return true;
	};
	const step =
		(name: string) =>
		async (..._args: unknown[]): Promise<boolean> => {
			journal.push(name);
			return !failed(name);
		};
	return {
		journal,
		deps: {
			read: async () => {
				journal.push("read");
				if ("read" in opts && reads === 0) {
					reads++;
					return opts.read;
				}
				const state = states[Math.min(reads++, states.length - 1)];
				return state === undefined ? undefined : { ...LOCKED, state };
			},
			profileApn: async () => {
				journal.push("profile");
				return "profileApn" in opts ? opts.profileApn : "internet";
			},
			disable: step("disable"),
			powerLow: step("low"),
			setInitialEps: async (_device, apn, family) => {
				journal.push(`eps:${apn}:${family}`);
				return !failed("eps");
			},
			enable: step("enable"),
			sleep: async (ms) => {
				journal.push(`sleep:${ms}`);
				clock.t += ms;
			},
			now: () => clock.t,
		},
	};
}

const AT = { rowIsFm350: true, deadlineAt: ATTACH_DEADLINE_MS };

describe("which save repairs the FM350's attach APN", () => {
	test("a searching or enabled FM350, with the APN the save left in the profile", async () => {
		for (const state of ["searching", "enabled"]) {
			const { deps, journal } = steps({
				states: [state, "searching", "registered"],
			});
			expect(await repairAttachApn(2, "c", AT, deps)).toEqual({ ok: true });
			expect(journal.slice(0, 4)).toEqual([
				"read",
				"profile",
				"disable",
				"low",
			]);
			expect(journal).toContain("eps:internet:ipv4");
		}
	});

	test("whatever ModemManager reports as the attach APN: a dial can have changed it since", async () => {
		// The read carries no APN at all: the decision does not look at one.
		const { deps, journal } = steps({ states: ["searching"] });
		await repairAttachApn(2, "c", AT, deps);
		expect(journal).toContain("eps:internet:ipv4");
	});

	test("a disabled FM350 too: an earlier repair can have left it so", async () => {
		const { deps, journal } = steps({
			states: ["disabled", "searching", "registered"],
		});
		expect(await repairAttachApn(2, "c", AT, deps)).toEqual({ ok: true });
		expect(journal).toContain("enable");
	});

	test("the ip type the modem reports is kept, and IPv4 stands in for none", async () => {
		for (const [family, sent] of [
			["ipv4v6", "ipv4v6"],
			[undefined, "ipv4"],
			["none", "ipv4"],
		] as const) {
			const { deps, journal } = steps({ read: { ...LOCKED, family } });
			await repairAttachApn(2, "c", AT, deps);
			expect(journal).toContain(`eps:internet:${sent}`);
		}
	});

	test("a registered or connected modem attached already: nothing to repair", async () => {
		for (const state of ["registered", "connecting", "connected"]) {
			const { deps, journal } = steps({ states: [state] });
			expect(await repairAttachApn(2, "c", AT, deps)).toBeUndefined();
			expect(journal).toEqual(["read"]);
		}
	});

	test("a modem in any other state is not touched", async () => {
		for (const state of [
			"disabling",
			"enabling",
			"locked",
			"failed",
			"initializing",
			"unknown",
		]) {
			const { deps, journal } = steps({ states: [state] });
			expect(await repairAttachApn(2, "c", AT, deps)).toBeUndefined();
			expect(journal).toEqual(["read"]);
		}
	});

	test("only the FM350-GL", async () => {
		const { deps, journal } = steps({
			read: { ...LOCKED, model: "RM520N-GL" },
		});
		expect(await repairAttachApn(2, "c", AT, deps)).toBeUndefined();
		expect(journal).toEqual(["read"]);
	});

	test("a modem that cannot be read is reported when its row names the FM350-GL", async () => {
		const named = steps({ read: undefined });
		expect(await repairAttachApn(2, "c", AT, named.deps)).toEqual({
			ok: false,
			step: "read",
		});
		const unnamed = steps({ read: undefined });
		expect(
			await repairAttachApn(2, "c", { ...AT, rowIsFm350: false }, unnamed.deps),
		).toBeUndefined();
		expect(named.journal).toEqual(["read"]);
	});

	test("a profile that cannot be read is reported, and nothing is sent", async () => {
		const { deps, journal } = steps({ profileApn: undefined });
		expect(await repairAttachApn(2, "c", AT, deps)).toEqual({
			ok: false,
			step: "read",
		});
		expect(journal).toEqual(["read", "profile"]);
	});

	test("no APN in the profile, or one mmcli would not take, is reported", async () => {
		for (const apn of ["", "with space", "a,b", "x=y", "a".repeat(101)]) {
			const { deps, journal } = steps({ profileApn: apn });
			expect(await repairAttachApn(2, "c", AT, deps)).toEqual({
				ok: false,
				step: "apn",
			});
			expect(journal).toEqual(["read", "profile"]);
		}
	});

	test("a save with no time left for the whole rewrite reports that and sends nothing", async () => {
		const clock = { t: ATTACH_DEADLINE_MS - ATTACH_REWRITE_MAX_MS + 1 };
		const { deps, journal } = steps({ clock });
		expect(await repairAttachApn(2, "c", AT, deps)).toEqual({
			ok: false,
			step: "time",
		});
		expect(journal).toEqual(["read", "profile"]);
	});

	test("every step at its bound, and the whole repair still ends by the deadline", async () => {
		const clock = { t: ATTACH_DEADLINE_MS - ATTACH_REWRITE_MAX_MS };
		const { deps } = steps({
			clock,
			fail: ["enable"],
			states: ["searching"],
		});
		const slow =
			(ms: number, step: (device: number) => Promise<boolean>) =>
			async (device: number) => {
				clock.t += ms;
				return step(device);
			};
		const atBound: AttachApnDeps = {
			...deps,
			read: async (device) => {
				clock.t += ATTACH_STEP_MS.read;
				return deps.read(device);
			},
			disable: slow(ATTACH_STEP_MS.disable, deps.disable),
			powerLow: slow(ATTACH_STEP_MS.low, deps.powerLow),
			setInitialEps: async (device, apn, family) => {
				clock.t += ATTACH_STEP_MS.eps;
				return deps.setInitialEps(device, apn, family);
			},
			enable: slow(ATTACH_STEP_MS.enable, deps.enable),
		};
		// The first read came before the check, so it is not counted here.
		clock.t -= ATTACH_STEP_MS.read;
		expect(await repairAttachApn(2, "c", AT, atBound)).toEqual({ ok: true });
		expect(clock.t).toBeLessThanOrEqual(ATTACH_DEADLINE_MS);
	});
});

describe("the rewrite: disable, low power, attach APN, enable", () => {
	test("in that order, with the saved APN and family, and read back", async () => {
		const { deps, journal } = steps();
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: true,
		});
		expect(journal).toEqual([
			"disable",
			"low",
			"eps:internet:ipv4",
			"enable",
			"read",
		]);
	});

	test("a disable that fails: nothing is written, and the modem is enabled all the same", async () => {
		const { deps, journal } = steps({ fail: ["disable"] });
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "disable",
		});
		expect(journal).toEqual(["disable", "enable", "read"]);
	});

	test("a disable that ran out of time and finished later: the enable is tried again after a pause", async () => {
		const { deps, journal } = steps({
			fail: ["disable", "enable"],
			states: ["searching"],
		});
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "disable",
		});
		expect(journal).toEqual([
			"disable",
			"enable",
			"sleep:5000",
			"enable",
			"read",
		]);
	});

	test("low power that is refused or not verified: no APN write, the modem is enabled again", async () => {
		const { deps, journal } = steps({ fail: ["low"] });
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "low",
		});
		expect(journal).toEqual(["disable", "low", "enable", "read"]);
	});

	test("an APN write that fails: the modem is enabled again", async () => {
		const { deps, journal } = steps({ fail: ["eps"] });
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "eps",
		});
		expect(journal).toEqual([
			"disable",
			"low",
			"eps:internet:ipv4",
			"enable",
			"read",
		]);
	});

	test("an enable that fails once and then works is a success", async () => {
		const { deps } = steps({ fail: ["enable"] });
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: true,
		});
	});

	test("a modem still disabled or disabling afterwards is the failure, whatever came before", async () => {
		for (const state of ["disabled", "disabling", "enabling"]) {
			const { deps } = steps({ fail: ["eps"], states: [state] });
			expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
				ok: false,
				step: "enable",
			});
		}
		// An enable that answered success counts for nothing when the modem says otherwise.
		const { deps } = steps({ states: ["disabled"] });
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "enable",
		});
	});

	test("an enable that failed twice and a modem that cannot be read: the enable is the failure", async () => {
		const { deps } = steps({ fail: ["enable", "enable"], states: [undefined] });
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "enable",
		});
	});

	test("an enable that answered success and a modem that cannot be read afterwards: not verified, the enable is the failure", async () => {
		const { deps } = steps({ states: [undefined] });
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "enable",
		});
	});

	test("an enable that failed but a modem that is back: the enable did its work", async () => {
		const { deps } = steps({
			fail: ["enable", "enable"],
			states: ["searching"],
		});
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: true,
		});
	});

	test("a step that throws counts as one that failed", async () => {
		const { deps, journal } = steps();
		const thrown: AttachApnDeps = {
			...deps,
			setInitialEps: async () => {
				journal.push("eps");
				throw new Error("mmcli died");
			},
		};
		expect(await rewriteAttachApn(2, "internet", "ipv4", thrown)).toEqual({
			ok: false,
			step: "eps",
		});
		expect(journal).toEqual(["disable", "low", "eps", "enable", "read"]);
	});
});

describe("after the rewrite the save waits for the registration", () => {
	function clock(states: ReadonlyArray<string | undefined>): AttachApnDeps {
		return steps({ states }).deps;
	}

	test("registered after a few reads", async () => {
		expect(
			await waitForRegistration(
				2,
				10_000,
				clock(["enabling", "searching", "registered"]),
			),
		).toBe(true);
	});

	test("connected counts too: NetworkManager dialled it by itself", async () => {
		expect(
			await waitForRegistration(2, 10_000, clock(["searching", "connected"])),
		).toBe(true);
	});

	test("still searching when the wait is over, and no read starts after it", async () => {
		const { deps, journal } = steps({ states: ["searching"] });
		expect(await waitForRegistration(2, 10_000, deps)).toBe(false);
		expect(deps.now()).toBe(10_000);
		expect(journal.filter((step) => step === "read")).toHaveLength(10);
	});

	test("a read that fails is read again, not taken as an answer", async () => {
		expect(
			await waitForRegistration(
				2,
				10_000,
				clock([undefined, "searching", "registered"]),
			),
		).toBe(true);
	});
});
