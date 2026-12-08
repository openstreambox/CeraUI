/**
 * The data-usage POLICY write path.
 *
 * Every case drives the REAL pinned `@ceralive/modem-control` against a real
 * temp file, so this suite reports what the installed package can actually do
 * rather than what a double says it can. There is no package double left to
 * inject: the `1.3.0` pin is exact and the setter is a static import, so
 * "installed but without the setter" is not a state this build can reach.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mintLinkId } from "../modules/modems/physical-identity.ts";
import {
	carryUsagePolicyToModem,
	dropUsagePolicyPointersAtNothing,
	getCachedUsagePolicy,
	isUsagePolicySupported,
	readUsagePolicy,
	refreshUsagePolicies,
	resetUsagePolicyState,
	usagePolicySlotKey,
	writeModemUsagePolicy,
	writeUsagePolicy,
} from "../modules/modems/usage-policy.ts";

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ceraui-usage-policy-"));
	process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = join(dir, "policy.json");
	resetUsagePolicyState();
});

afterEach(async () => {
	resetUsagePolicyState();
	delete process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
	await rm(dir, { recursive: true, force: true });
});

describe("usagePolicySlotKey", () => {
	test("prefers the stable key, because a legacy id is an MM index a replug re-issues", () => {
		expect(usagePolicySlotKey("2", "usb-1-1.4")).toBe("stable:usb-1-1.4");
	});

	test("falls back to the legacy id rather than filing no policy at all", () => {
		expect(usagePolicySlotKey("2")).toBe("modem:2");
		expect(usagePolicySlotKey("2", "")).toBe("modem:2");
	});

	test("two devices never share a slot", () => {
		expect(usagePolicySlotKey("2", "a")).not.toBe(usagePolicySlotKey("2", "b"));
		expect(usagePolicySlotKey("2")).not.toBe(usagePolicySlotKey("3"));
	});
});

describe("the REAL pinned @ceralive/modem-control", () => {
	test("the exact pin GUARANTEES the write, so the wire never claims otherwise", async () => {
		// `modem.data_usage_policy.supported` is published on every row, so this
		// is the one place the wire's claim is checked against the package that
		// has to honour it. A pin that could not write would have to fail here
		// rather than reach an operator as a control that does nothing.
		await refreshUsagePolicies();
		expect(isUsagePolicySupported()).toBe(true);

		const applied = await writeUsagePolicy("modem:1", { cycleDay: 5 });
		expect(applied).toEqual({ ok: true, policy: { cycleDay: 5 } });
		expect(getCachedUsagePolicy("modem:1")).toEqual({ cycleDay: 5 });
	});

	test("a write round-trips through a real file and reaches the sync cache", async () => {
		await refreshUsagePolicies();

		const written = await writeUsagePolicy("stable:usb-1-1.4", {
			cycleDay: 17,
			thresholdBytes: 10_737_418_240,
		});
		expect(written).toEqual({
			ok: true,
			policy: { cycleDay: 17, thresholdBytes: 10_737_418_240 },
		});
		expect(getCachedUsagePolicy("stable:usb-1-1.4")).toEqual({
			cycleDay: 17,
			thresholdBytes: 10_737_418_240,
		});

		// A fresh process reads the same file back.
		resetUsagePolicyState();
		await refreshUsagePolicies();
		expect(getCachedUsagePolicy("stable:usb-1-1.4")).toEqual({
			cycleDay: 17,
			thresholdBytes: 10_737_418_240,
		});
	});

	test("an OMITTED field is left alone and an explicit null clears it", async () => {
		await refreshUsagePolicies();

		await writeUsagePolicy("modem:1", {
			cycleDay: 9,
			thresholdBytes: 1_000_000,
		});
		await writeUsagePolicy("modem:1", { thresholdBytes: 2_000_000 });
		expect(getCachedUsagePolicy("modem:1")).toEqual({
			cycleDay: 9,
			thresholdBytes: 2_000_000,
		});

		await writeUsagePolicy("modem:1", { cycleDay: null });
		expect(getCachedUsagePolicy("modem:1")).toEqual({
			thresholdBytes: 2_000_000,
		});

		await writeUsagePolicy("modem:1", { thresholdBytes: null });
		expect(getCachedUsagePolicy("modem:1")).toBeUndefined();
	});

	test("an out-of-range day is refused, and the stored policy is untouched", async () => {
		await refreshUsagePolicies();

		await writeUsagePolicy("modem:1", { cycleDay: 9 });
		const refused = await writeUsagePolicy("modem:1", { cycleDay: 99 });

		expect(refused).toEqual({
			ok: false,
			reason: "usage_policy_write_failed",
		});
		expect(getCachedUsagePolicy("modem:1")).toEqual({ cycleDay: 9 });
	});

	test("one modem's policy never disturbs another's", async () => {
		await refreshUsagePolicies();

		await writeUsagePolicy("modem:1", { cycleDay: 1 });
		await writeUsagePolicy("modem:2", { cycleDay: 20 });
		await writeUsagePolicy("modem:1", { cycleDay: 5 });

		expect(getCachedUsagePolicy("modem:1")).toEqual({ cycleDay: 5 });
		expect(getCachedUsagePolicy("modem:2")).toEqual({ cycleDay: 20 });
	});
});

describe("a policy stays with a modem whose settings are filed under its port", () => {
	// Port keys as they differ between two boots, and two modems' own keys.
	const PORT_9 = "platform-xhci-hcd.9.auto-usb-0:1";
	const PORT_10 = "platform-xhci-hcd.10.auto-usb-0:1";
	const modemA = mintLinkId(`modem-unit:${"a".repeat(64)}`);
	const modemB = mintLinkId(`modem-unit:${"b".repeat(64)}`);
	const on = (stableKey: string, deviceKey?: string) => ({
		legacyId: "0",
		stableKey,
		deviceKey,
	});
	const WARNING = { cycleDay: 5, thresholdBytes: 1_000_000 };
	const CLEAR = { cycleDay: null, thresholdBytes: null };
	/** A restart: only the file is left. */
	const restart = async () => {
		resetUsagePolicyState();
		await refreshUsagePolicies();
	};
	/** The released write: the port slot, and nothing else. */
	const releasedWrite = (
		stableKey: string,
		change: Parameters<typeof writeUsagePolicy>[1],
	) => writeUsagePolicy(usagePolicySlotKey("0", stableKey), change);

	test("set on one port key, read on another after a restart", async () => {
		await writeModemUsagePolicy(on(PORT_9, modemA), WARNING);
		await restart();
		expect(readUsagePolicy(on(PORT_10, modemA))).toEqual(WARNING);
	});

	test("it is that modem's alone: another known modem on the old port key has none", async () => {
		await writeModemUsagePolicy(on(PORT_9, modemA), WARNING);
		expect(readUsagePolicy(on(PORT_9, modemB))).toBeUndefined();
		// A modem that is not known by itself has only the port to go by.
		expect(readUsagePolicy(on(PORT_9))).toEqual(WARNING);
	});

	test("a modem with a usable serial, or one not listed yet, is filed under the port slot alone, as before", async () => {
		const written = await writeModemUsagePolicy(on(PORT_9), WARNING);
		expect(written).toEqual({ ok: true, policy: WARNING });
		await restart();
		expect(getCachedUsagePolicy(`stable:${PORT_9}`)).toEqual(WARNING);
		expect(readUsagePolicy(on(PORT_10))).toBeUndefined();
	});

	test("a policy from before goes to the modem on that port, once", async () => {
		await releasedWrite(PORT_9, WARNING);
		expect(await carryUsagePolicyToModem(on(PORT_9, modemA))).toBe(true);
		expect(await carryUsagePolicyToModem(on(PORT_9, modemA))).toBe(false);
		// The other modem later sits on that port key: the policy is not its own.
		expect(await carryUsagePolicyToModem(on(PORT_9, modemB))).toBe(false);
		await restart();
		expect(readUsagePolicy(on(PORT_10, modemA))).toEqual(WARNING);
		expect(readUsagePolicy(on(PORT_9, modemB))).toBeUndefined();
	});

	test("cleared on a new port key, it does not come back on the old one", async () => {
		await writeModemUsagePolicy(on(PORT_9, modemA), WARNING);
		const cleared = await writeModemUsagePolicy(on(PORT_10, modemA), CLEAR);
		expect(cleared).toEqual({ ok: true, policy: {} });
		await restart();
		expect(readUsagePolicy(on(PORT_9, modemA))).toBeUndefined();
		expect(readUsagePolicy(on(PORT_9))).toBeUndefined();
	});

	test("changing one field on a new port key keeps the other and moves the policy there", async () => {
		await writeModemUsagePolicy(on(PORT_9, modemA), WARNING);
		const changed = await writeModemUsagePolicy(on(PORT_10, modemA), {
			cycleDay: 20,
		});
		expect(changed).toEqual({
			ok: true,
			policy: { cycleDay: 20, thresholdBytes: 1_000_000 },
		});
		await restart();
		expect(getCachedUsagePolicy(`stable:${PORT_9}`)).toBeUndefined();
		expect(readUsagePolicy(on(PORT_9, modemA))).toEqual(
			changed.ok ? changed.policy : {},
		);
	});

	test("two modems never share a policy: one set on the port another's is filed on leaves that one alone", async () => {
		await writeModemUsagePolicy(on(PORT_9, modemA), WARNING);
		await writeModemUsagePolicy(on(PORT_9, modemB), { cycleDay: 28 });
		await restart();
		expect(readUsagePolicy(on(PORT_10, modemA))).toEqual(WARNING);
		expect(readUsagePolicy(on(PORT_9, modemB))).toEqual({ cycleDay: 28 });
		// Clearing the one does not clear the other.
		await writeModemUsagePolicy(on(PORT_9, modemB), CLEAR);
		expect(readUsagePolicy(on(PORT_10, modemA))).toEqual(WARNING);
	});

	test("what a release without these slots changes or clears on the port slot is what counts afterwards", async () => {
		await writeModemUsagePolicy(on(PORT_9, modemA), WARNING);
		await releasedWrite(PORT_9, { thresholdBytes: 2_000_000 });
		await restart();
		expect(readUsagePolicy(on(PORT_10, modemA))).toEqual({
			cycleDay: 5,
			thresholdBytes: 2_000_000,
		});

		await releasedWrite(PORT_9, CLEAR);
		await restart();
		expect(readUsagePolicy(on(PORT_10, modemA))).toBeUndefined();
		// The slot that pointed at the cleared one goes when the modem list is read.
		expect(await dropUsagePolicyPointersAtNothing()).toBe(true);
		await restart();
		expect(await dropUsagePolicyPointersAtNothing()).toBe(false);
	});
});
