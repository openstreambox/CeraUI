import { describe, expect, test } from "bun:test";

import {
	type AttachApnDeps,
	type AttachApnRead,
	decideAttachApn,
	rewriteAttachApn,
	waitForRegistration,
} from "./fm350-attach-apn.ts";

const LOCKED: AttachApnRead = {
	model: "FM350-GL",
	state: "searching",
	apn: "wrong.apn",
	family: "ipv4",
};

describe("which save rewrites the FM350's attach APN", () => {
	test("a searching FM350 whose attach APN is not the saved one", () => {
		expect(decideAttachApn(LOCKED, "internet")).toEqual({
			run: true,
			apn: "internet",
			family: "ipv4",
		});
	});

	test("an enabled FM350 that is not registered, too", () => {
		expect(
			decideAttachApn({ ...LOCKED, state: "enabled" }, "internet").run,
		).toBe(true);
	});

	test("an attach APN that cannot be read is rewritten as well", () => {
		const { apn: _apn, ...noApn } = LOCKED;
		expect(decideAttachApn(noApn, "internet").run).toBe(true);
	});

	test("the ip type the modem reports is kept, and IPv4 stands in for none", () => {
		expect(
			decideAttachApn({ ...LOCKED, family: "ipv4v6" }, "internet"),
		).toEqual({ run: true, apn: "internet", family: "ipv4v6" });
		const { family: _family, ...noFamily } = LOCKED;
		expect(decideAttachApn(noFamily, "internet")).toEqual({
			run: true,
			apn: "internet",
			family: "ipv4",
		});
		expect(decideAttachApn({ ...LOCKED, family: "none" }, "internet")).toEqual({
			run: true,
			apn: "internet",
			family: "ipv4",
		});
	});

	test("APNs compare without case", () => {
		expect(decideAttachApn(LOCKED, "WRONG.apn")).toEqual({
			run: false,
			why: "same-apn",
		});
	});

	test("a registered or connected modem attached already: nothing to rewrite", () => {
		for (const state of ["registered", "connecting", "connected"]) {
			expect(decideAttachApn({ ...LOCKED, state }, "internet")).toEqual({
				run: false,
				why: "attached",
			});
		}
	});

	test("a modem in any other state is not touched", () => {
		for (const state of [
			"disabled",
			"disabling",
			"enabling",
			"locked",
			"failed",
			"initializing",
			"unknown",
		]) {
			expect(decideAttachApn({ ...LOCKED, state }, "internet")).toEqual({
				run: false,
				why: "state",
			});
		}
	});

	test("only the FM350-GL", () => {
		expect(
			decideAttachApn({ ...LOCKED, model: "RM520N-GL" }, "internet"),
		).toEqual({ run: false, why: "model" });
	});

	test("no APN, or one mmcli would not take, is no rewrite", () => {
		for (const apn of ["", "with space", "a,b", "x=y", "a".repeat(101)]) {
			expect(decideAttachApn(LOCKED, apn)).toEqual({ run: false, why: "apn" });
		}
	});

	test("a modem that cannot be read is not touched", () => {
		expect(decideAttachApn(undefined, "internet")).toEqual({
			run: false,
			why: "unreadable",
		});
	});
});

function steps(fail: ReadonlyArray<string> = []): {
	deps: AttachApnDeps;
	journal: string[];
} {
	const journal: string[] = [];
	const failing = [...fail];
	const step =
		(name: string) =>
		async (..._args: unknown[]): Promise<boolean> => {
			journal.push(name);
			const at = failing.indexOf(name);
			if (at === -1) return true;
			failing.splice(at, 1);
			return false;
		};
	return {
		journal,
		deps: {
			read: async () => LOCKED,
			disable: step("disable"),
			powerLow: step("low"),
			setInitialEps: async (_device, apn, family) => {
				journal.push(`eps:${apn}:${family}`);
				const at = failing.indexOf("eps");
				if (at === -1) return true;
				failing.splice(at, 1);
				return false;
			},
			enable: step("enable"),
			sleep: async () => undefined,
			now: () => 0,
		},
	};
}

describe("the rewrite: disable, low power, attach APN, enable", () => {
	test("in that order, with the saved APN and family", async () => {
		const { deps, journal } = steps();
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: true,
		});
		expect(journal).toEqual(["disable", "low", "eps:internet:ipv4", "enable"]);
	});

	test("a disable that fails stops there: nothing else is sent", async () => {
		const { deps, journal } = steps(["disable"]);
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "disable",
		});
		expect(journal).toEqual(["disable"]);
	});

	test("low power that is refused or not verified: no APN write, the modem is enabled again", async () => {
		const { deps, journal } = steps(["low"]);
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "low",
		});
		expect(journal).toEqual(["disable", "low", "enable"]);
	});

	test("an APN write that fails: the modem is enabled again", async () => {
		const { deps, journal } = steps(["eps"]);
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: false,
			step: "eps",
		});
		expect(journal).toEqual(["disable", "low", "eps:internet:ipv4", "enable"]);
	});

	test("an enable that fails is tried once more", async () => {
		const { deps, journal } = steps(["enable"]);
		expect(await rewriteAttachApn(2, "internet", "ipv4", deps)).toEqual({
			ok: true,
		});
		expect(journal).toEqual([
			"disable",
			"low",
			"eps:internet:ipv4",
			"enable",
			"enable",
		]);
	});

	test("an enable that fails twice is the failure, whatever came before", async () => {
		const both = steps(["enable", "enable"]);
		expect(await rewriteAttachApn(2, "internet", "ipv4", both.deps)).toEqual({
			ok: false,
			step: "enable",
		});
		const afterEps = steps(["eps", "enable", "enable"]);
		expect(
			await rewriteAttachApn(2, "internet", "ipv4", afterEps.deps),
		).toEqual({ ok: false, step: "enable" });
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
		expect(journal).toEqual(["disable", "low", "eps", "enable"]);
	});
});

describe("after the rewrite the save waits for the registration", () => {
	function clock(states: ReadonlyArray<string | undefined>): AttachApnDeps {
		let t = 0;
		let i = 0;
		return {
			...steps().deps,
			read: async () => {
				const state = states[Math.min(i++, states.length - 1)];
				return state === undefined ? undefined : { ...LOCKED, state };
			},
			sleep: async (ms) => {
				t += ms;
			},
			now: () => t,
		};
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

	test("still searching when the wait is over", async () => {
		const deps = clock(["searching"]);
		expect(await waitForRegistration(2, 10_000, deps)).toBe(false);
		expect(deps.now()).toBeGreaterThanOrEqual(10_000);
		expect(deps.now()).toBeLessThan(12_000);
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
