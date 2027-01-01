import { expect, test } from "bun:test";
import {
	type CarrierIntent,
	effectiveCarrierAutomatic,
	newCarrierIntent,
} from "./automatic-carrier-intent.ts";
import {
	type CarrierProfileDeps,
	reconcileAutomaticCarrierProfile,
	restoreAutomaticCarrierProfile,
} from "./automatic-carrier-profile.ts";
import { bearerIpFamilyFields } from "./bearer-ip-family.ts";
import { selectCarrierProfile } from "./carrier-profile-scope.ts";
import type { ReadyModemSim } from "./modem-registration.ts";
import {
	type CarrierPolicy,
	selectSubscription,
} from "./subscription-policy.ts";

const identity = {
	uuid: "synthetic-profile",
	deviceId: "synthetic-device",
	simId: "89000000000000000000",
};
const choice = selectSubscription({ homePlmn: "310410", gid1: "20FF" });
if (choice.state !== "recognized") throw new Error("Invalid policy fixture");
const policy = choice.policy;
function fixture() {
	const original: Record<string, string> = {
		"gsm.apn": "old.invalid",
		"gsm.auto-config": "yes",
		"ipv4.method": "auto",
		"ipv6.method": "ignore",
		"ipv6.never-default": "no",
		"ipv6.route-table": "0",
		"ipv6.routing-rules": "",
		"ipv6.ip6-privacy": "-1",
		"ipv6.ignore-auto-dns": "no",
	};
	let fields = { ...original };
	let intent: CarrierIntent | undefined;
	let pair = { ...identity };
	let present = true;
	let live = true;
	let partial = false;
	let refuseRestore = false;
	let writes = 0;
	let onArmed = () => {};
	let inverse: Readonly<Record<string, unknown>> = {};
	const calls: string[] = [];
	const deps: CarrierProfileDeps = {
		readFields: async (_uuid, names) =>
			names.map((name) =>
				name === "gsm.device-id"
					? pair.deviceId
					: name === "gsm.sim-id"
						? pair.simId
						: fields[name],
			),
		writeFields: async (_uuid, next) => {
			calls.push("nm-write");
			writes++;
			if (partial && writes === 1) {
				fields["gsm.apn"] = "partial.invalid";
				return false;
			}
			if (refuseRestore && writes > 1) return false;
			fields = { ...fields, ...next };
			return true;
		},
		pairPresent: async () => present,
		readIntent: async () => intent,
		writeIntent: async (_identity, next) => {
			calls.push(next ? `intent-${next.mode}-${next.phase}` : "intent-absent");
			intent = next;
		},
		journal: async (_key, _kind, before, work) => {
			inverse = before;
			calls.push("armed");
			onArmed();
			const result = await work({
				entry: {} as never,
				markExecuting: async () => {
					calls.push("executing");
				},
				markFailed: async () => {},
			});
			calls.push(result.confirmed ? "confirmed" : "blocked");
			return { ok: true, value: result.value };
		},
	};
	return {
		deps,
		original,
		calls,
		fields: () => fields,
		intent: () => intent,
		inverse: () => inverse,
		current: async () => live,
		setIntent: (v: CarrierIntent | undefined) => {
			intent = v;
		},
		setNmAutomatic: (v: boolean) => {
			fields["gsm.auto-config"] = v ? "yes" : "no";
		},
		setApn: (v: string) => {
			fields["gsm.apn"] = v;
		},
		setPair: (v: typeof identity) => {
			pair = v;
		},
		setPresent: (v: boolean) => {
			present = v;
		},
		setLive: (v: boolean) => {
			live = v;
		},
		setPartial: () => {
			partial = true;
		},
		setRefuseRestore: () => {
			refuseRestore = true;
		},
		onArmed: (f: () => void) => {
			onArmed = f;
		},
	};
}

test("subscription-derived APN is journaled and intent survives NM auto-config=no", async () => {
	const f = fixture();
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("updated");
	expect(f.calls).toEqual([
		"armed",
		"executing",
		"intent-automatic-pending",
		"nm-write",
		"intent-automatic-applied",
		"confirmed",
	]);
	// A dual-stack carrier keeps the box's IPv4 request; the APN is what changes.
	expect(f.fields()).toMatchObject({
		"gsm.apn": "ereseller",
		"gsm.auto-config": "no",
		"ipv4.method": "auto",
		"ipv6.method": "ignore",
	});
	expect(effectiveCarrierAutomatic(f.intent(), false, "ereseller")).toBe(true);
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("unchanged");
	expect(f.calls.filter((x) => x === "nm-write")).toHaveLength(1);
});

test("manual and out-of-band custom APN policies are preserved", async () => {
	const f = fixture();
	f.setNmAutomatic(false);
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("preserved");
	f.setIntent(newCarrierIntent(identity, "manual"));
	f.setNmAutomatic(true);
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("preserved");
	f.setIntent(newCarrierIntent(identity, "automatic", "ereseller"));
	f.setNmAutomatic(false);
	f.setApn("manual.invalid");
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("preserved");
	expect(f.calls).toEqual([]);
});

test("unqualified, stale subscription and moved SIM cannot dispatch", async () => {
	const f = fixture();
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			{ ...policy, qualified: false },
			f.current,
			f.deps,
		),
	).toBe("refused");
	f.setPair({ ...identity, simId: "other" });
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("refused");
	f.setPair(identity);
	f.onArmed(() => f.setLive(false));
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("refused");
	expect(f.calls).not.toContain("nm-write");
	expect(f.calls).not.toContain("intent-automatic-pending");
});

test("partial failure restores the profile and the absence of old provenance", async () => {
	const f = fixture();
	f.setPartial();
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("failed");
	expect(f.fields()).toEqual(f.original);
	expect(f.intent()).toBeUndefined();
	expect(f.calls.at(-1)).toBe("confirmed");
});

test("unverified inverse retains the durable block", async () => {
	const f = fixture();
	f.setPartial();
	f.setRefuseRestore();
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
		),
	).toBe("failed");
	expect(f.calls.at(-1)).toBe("blocked");
});

test("restart inverse restores prior profile and provenance only for the original pair", async () => {
	const f = fixture();
	await reconcileAutomaticCarrierProfile(
		"key",
		identity,
		policy,
		f.current,
		f.deps,
	);
	f.setPair({ ...identity, simId: "other" });
	expect(await restoreAutomaticCarrierProfile("key", f.inverse(), f.deps)).toBe(
		"failed",
	);
	f.setPair(identity);
	expect(await restoreAutomaticCarrierProfile("key", f.inverse(), f.deps)).toBe(
		"restored",
	);
	expect(f.fields()).toEqual(f.original);
	expect(f.intent()).toBeUndefined();
	expect(await restoreAutomaticCarrierProfile("key", {}, f.deps)).toBe(
		"failed",
	);
});

test("an IPv6-only carrier's profile asks for dual stack with source-only IPv6", async () => {
	const tmo = selectSubscription({ homePlmn: "310260", gid1: "6910" });
	if (tmo.state !== "recognized") throw new Error("Invalid policy fixture");
	expect(tmo.policy.requestFamily).toBe("ipv4v6");
	const f = fixture();
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			tmo.policy,
			f.current,
			f.deps,
		),
	).toBe("updated");
	expect(f.fields()).toMatchObject({
		"gsm.apn": "fast.t-mobile.com",
		"gsm.auto-config": "no",
		"ipv4.method": "auto",
		"ipv6.method": "auto",
		"ipv6.never-default": "yes",
		"ipv6.ip6-privacy": "0",
	});
});

test("a report without the attach type does not take IPv6 away from a stored profile", async () => {
	const f = fixture();
	const report = (attach: { attachIpType?: string }) => {
		const sim = selectSubscription({
			homePlmn: "310410",
			gid1: "20FF",
			...attach,
		});
		if (sim.state !== "recognized") throw new Error("Invalid policy fixture");
		return reconcileAutomaticCarrierProfile(
			"key",
			identity,
			sim.policy,
			f.current,
			f.deps,
			"apn-and-family",
			"wwan0",
		);
	};
	// The network attached this modem with IPv6 alone.
	expect(await report({ attachIpType: "ipv6" })).toBe("updated");
	const stored = f.fields();
	expect(stored["ipv6.method"]).toBe("auto");

	expect(await report({})).toBe("unchanged");
	expect(f.fields()).toEqual(stored);
});

test("an IPv6-only carrier's profile keeps the modem's own IPv6 route", async () => {
	const tmo = selectSubscription({ homePlmn: "310260", gid1: "6910" });
	if (tmo.state !== "recognized") throw new Error("Invalid policy fixture");
	const f = fixture();
	const run = () =>
		reconcileAutomaticCarrierProfile(
			"key",
			identity,
			tmo.policy,
			f.current,
			f.deps,
			"apn-and-family",
			"wwu1u4i4",
		);
	expect(await run()).toBe("updated");
	// What registration stores for the same modem, so the two never take turns.
	expect(f.fields()).toMatchObject(bearerIpFamilyFields("ipv4v6", "wwu1u4i4"));
	expect(f.fields()["ipv6.routing-rules"]).toContain(" oif wwu1u4i4 ");
	expect(await run()).toBe("unchanged");
	// An undo record from before the two route fields existed: none were set.
	const {
		"ipv6.route-table": _table,
		"ipv6.routing-rules": _rules,
		...older
	} = f.original;
	expect(
		await restoreAutomaticCarrierProfile(
			"key",
			{ ...f.inverse(), fields: older },
			f.deps,
		),
	).toBe("restored");
	expect(f.fields()).toEqual(f.original);
});

const verizon = (() => {
	const pick = selectSubscription({ homePlmn: "311480" });
	if (pick.state !== "not-qualified") throw new Error("Invalid policy fixture");
	return pick.policy;
})() satisfies CarrierPolicy;

test("apn scope gives an automatic Verizon profile vzwinternet and leaves its family", async () => {
	// What NetworkManager's lookup dials here is `vzwims`, which carries no data.
	const f = fixture();
	f.setApn("");
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			verizon,
			f.current,
			f.deps,
			"apn",
		),
	).toBe("updated");
	expect(f.fields()).toEqual({
		...f.original,
		"gsm.apn": "vzwinternet",
		"gsm.auto-config": "no",
	});
	expect(f.intent()).toEqual(
		newCarrierIntent(identity, "automatic", "vzwinternet"),
	);
	expect(effectiveCarrierAutomatic(f.intent(), false, "vzwinternet")).toBe(
		true,
	);
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			verizon,
			f.current,
			f.deps,
			"apn",
		),
	).toBe("unchanged");
	expect(f.calls.filter((x) => x === "nm-write")).toHaveLength(1);
});

test("apn scope never touches a manual profile, typed or left by an older build", async () => {
	const f = fixture();
	// Image 6's first-boot profile: `internet`, NetworkManager lookup off, no intent.
	f.setNmAutomatic(false);
	f.setApn("internet");
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			verizon,
			f.current,
			f.deps,
			"apn",
		),
	).toBe("preserved");
	f.setIntent(newCarrierIntent(identity, "manual"));
	f.setNmAutomatic(true);
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			policy,
			f.current,
			f.deps,
			"apn",
		),
	).toBe("preserved");
	expect(f.calls).toEqual([]);
});

test("apn scope leaves a profile that already dials the row's APN as it is", async () => {
	const f = fixture();
	// A provider-database APN (#266): pending intent expecting the same value.
	f.setNmAutomatic(false);
	f.setApn("vzwinternet");
	f.setIntent({
		...newCarrierIntent(identity, "automatic"),
		pendingApn: "vzwinternet",
	});
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			verizon,
			f.current,
			f.deps,
			"apn",
		),
	).toBe("unchanged");
	expect(f.calls).toEqual([]);
});

test("apn scope on a qualified row writes its APN but no family", async () => {
	const f = fixture();
	f.setApn("NXTGENPHONE");
	expect(
		await reconcileAutomaticCarrierProfile(
			"key",
			identity,
			{ ...policy, requestFamily: "ipv6" },
			f.current,
			f.deps,
			"apn",
		),
	).toBe("updated");
	expect(f.fields()).toEqual({
		...f.original,
		"gsm.apn": "ereseller",
		"gsm.auto-config": "no",
	});
});

function readySim(
	model: string,
	firmware: string,
	port: "qmi" | "mbim" | "rndis",
	sim: { home: string; spn?: string },
): ReadyModemSim {
	return {
		modemInfo: {
			"modem.generic.model": model,
			"modem.generic.revision": firmware,
			"modem.generic.ports": [`wwan0 (${port === "rndis" ? "net" : port})`],
			"modem.generic.device-identifier": "synthetic-device",
			"modem.3gpp.operator-code": sim.home,
			"modem.3gpp.registration-state": "home",
		},
		simInfo: {
			"sim.properties.iccid": "89000000000000000000",
			"sim.properties.operator-code": sim.home,
			...(sim.spn ? { "sim.properties.operator-name": sim.spn } : {}),
		},
	} as unknown as ReadyModemSim;
}

test("every transport gets the carrier row's APN; only an admitted one its family", () => {
	const dell = ["DW5821e Snapdragon X20 LTE", "T77W968.F1.0.0.5.2.GC.013\n050"];
	const fm350 = ["FM350-GL", "81600.0000.00.29.18.01"];
	const rm520 = ["RM520N-GL", "RM520NGLAAR01A08M4G"];
	const pick = (
		[model, firmware]: string[],
		port: "qmi" | "mbim" | "rndis",
		sim: { home: string; spn?: string },
	) => {
		const chosen = selectCarrierProfile(
			readySim(model ?? "", firmware ?? "", port, sim),
		);
		return chosen && { apn: chosen.policy.apn, scope: chosen.scope };
	};
	// The two modems of the 29 Nov board read: no adapter admits either.
	expect(pick(dell, "mbim", { home: "311480", spn: "US  Mobile" })).toEqual({
		apn: "vzwinternet",
		scope: "apn",
	});
	expect(pick(fm350, "rndis", { home: "310280", spn: "Dark Star" })).toEqual({
		apn: "ereseller",
		scope: "apn",
	});
	// An admitted transport on a qualified row keeps the full takeover.
	expect(pick(rm520, "qmi", { home: "310260" })).toEqual({
		apn: "fast.t-mobile.com",
		scope: "apn-and-family",
	});
	// Verizon is not qualified for the family, on any transport.
	expect(pick(rm520, "qmi", { home: "311480" })).toEqual({
		apn: "vzwinternet",
		scope: "apn",
	});
	// No row: NetworkManager keeps the choice (and #266 judges new profiles).
	expect(pick(rm520, "qmi", { home: "26201" })).toBeUndefined();
	// The generic AT&T row matches any SIM on the network code: only where an
	// adapter admits the transport. A Dark Star read without its SPN is such a
	// SIM, so it never turns an applied ereseller into broadband.
	expect(pick(dell, "mbim", { home: "310410" })).toBeUndefined();
	expect(pick(fm350, "rndis", { home: "310280" })).toBeUndefined();
	expect(pick(rm520, "qmi", { home: "310410" })).toEqual({
		apn: "broadband",
		scope: "apn-and-family",
	});
	// An admitted modem keeps the row it was prepared for: a Dark Star SIM
	// there stays on the generic AT&T takeover, as before the SPN row.
	expect(pick(rm520, "qmi", { home: "310410", spn: "Dark Star" })).toEqual({
		apn: "broadband",
		scope: "apn-and-family",
	});
});
