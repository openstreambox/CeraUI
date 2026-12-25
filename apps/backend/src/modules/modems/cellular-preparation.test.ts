import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isModemMutationHeld,
	type LifecycleLease,
	resetLifecycleInterlock,
	setMutationBlocks,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
} from "../streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../streaming/recovery-barrier.ts";
import {
	automaticActivationReady,
	type CellularPreparationDeps,
	defaultCellularPreparationDeps,
	type PreparationRecord,
	preparationKey,
	prepareCellularActivation,
	runCellularPreparation,
} from "./cellular-preparation.ts";
import type { CellularControlTarget } from "./modems.ts";
import * as modemReads from "./modems.ts";
import * as modemRoster from "./modems-state.ts";
import {
	resetMutationBlockDeps,
	setMutationBlockDeps,
} from "./mutation-blocks.ts";
import * as modemKeys from "./mutation-identity.ts";
import {
	readMutationEntry,
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "./mutation-journal.ts";
import {
	withBackgroundModemLease,
	withJournaledModemMutation,
} from "./mutation-lease.ts";
import {
	resetMutationCaptureDeps,
	setMutationCaptureDeps,
} from "./mutation-rollback.ts";
import { selectSubscription } from "./subscription-policy.ts";

const decision = selectSubscription({ homePlmn: "310260" });
if (decision.state !== "recognized") throw new Error("Policy fixture");
const policy = decision.policy;
const UUID = "121ca73b-9f75-42bd-a737-2c447ca44001";
function fixture(equipment = "000000000000001") {
	let generation = "epoch-one",
		raw: "N" | "Y" = "N",
		qmap = 1,
		initial = { apn: "foreign.invalid", family: "ipv4" as const };
	let autoconnect = "yes",
		simId = "89000000000000000000",
		swaps = 0,
		live = true,
		setterFails = false,
		hostReset: "returns" | "refused" | "leaves-unanswered" = "returns",
		serialReset: "returns" | "refused" = "returns",
		port: "answers" | "silent" | "garbled" = "answers",
		subscriber = "000000000000001",
		state: string | undefined = "registered",
		now = 0;
	const records = new Map<string, PreparationRecord>();
	/** What the module held before each SIM's first write. */
	const found = new Map<string, typeof initial>();
	const calls: string[] = [];
	const target = () =>
		({
			id: 1,
			key: "synthetic-usb-key",
			deviceId: "synthetic-device",
			simId,
			equipment,
			subscriber,
			generation,
			ifindex: "19",
			ifname: "wwan0",
			netDevice: "synthetic-net-device",
			usbDevice: "synthetic-usb",
			identity: {
				model: "RM520N-GL",
				firmware: "RM520NGLAAR01A08M4G",
				mode: "qmi",
			},
			initialEps: initial,
			sim: {} as never,
		}) as CellularControlTarget;
	const deps: CellularPreparationDeps = {
		target: async () => target(),
		state: async () => state,
		present: async (value) => value.generation === generation && live,
		acquire: async () => {
			calls.push("acquire");
			if (port === "silent") throw new Error("Synthetic silence");
			return {
				valid: async () => true,
				verifySubscriber: async () => true,
				readAutoConnect: async () => {
					calls.push("qmap-read");
					return port === "garbled" ? undefined : qmap;
				},
				disableAutoConnect: async () => {
					expect(
						[...records.values()].some(
							(r) => r.kind === "qmap" && r.original === qmap,
						),
					).toBe(true);
					calls.push("qmap-fix");
					qmap = 0;
					return true;
				},
				reset: async () => {
					calls.push("serial-reset");
					if (serialReset === "refused") throw new Error("Synthetic refusal");
					generation = "epoch-two";
				},
				close: async () => {
					calls.push("release");
				},
				registration: async () => true,
				defineContext: async () => {},
				activateContext: async () => {},
				readIpv4Grant: async () => undefined,
			};
		},
		raw: async () => raw,
		writeRaw: async (_target, value) => {
			calls.push("raw");
			raw = value;
			return true;
		},
		setEps: async (_target, wanted) => {
			if (!found.has(simId)) found.set(simId, initial);
			const record = records.get(preparationKey("eps", equipment, simId));
			expect(record).toMatchObject({
				original: found.get(simId),
				attempted: true,
				phase: "awaiting-usb",
			});
			calls.push("eps-set");
			if (setterFails) return false;
			initial = { ...wanted } as typeof initial;
			return true;
		},
		reset: async () => {
			calls.push("host-reset");
			if (hostReset === "refused") return false;
			generation = "epoch-three";
			return hostReset === "returns";
		},
		read: async (key) => records.get(key),
		write: async (record) => {
			calls.push(
				`persist-${record.kind}-${"phase" in record ? record.phase : "baseline"}`,
			);
			records.set(record.key, structuredClone(record));
		},
		fields: async () =>
			["synthetic-device", simId, "yes", "", autoconnect, "legacy"] as never,
		setFields: async (_uuid, fields) => {
			calls.push("profile-demote");
			autoconnect = fields["connection.autoconnect"] ?? autoconnect;
			return true;
		},
		intent: async () => undefined,
		provenance: async () => undefined,
		journal: async (_key, _kind, preState, work) => {
			if (typeof preState === "function") {
				const prepared = await preState();
				if ("value" in prepared) return { ok: true, value: prepared.value };
			}
			calls.push("armed");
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
		background: async (key, run) => ({
			ok: true,
			value: await run({
				stableKey: key ?? "",
				tryUpgrade: () => true,
				release: () => {},
			}),
		}),
		now: () => now,
		autoConfigSupported: () => true,
	};
	return {
		deps,
		calls,
		records,
		target,
		current: async () => live,
		raw: () => raw,
		/** What the host's interface has after the modem came back over USB. */
		setRaw: (value: typeof raw) => {
			raw = value;
		},
		setInitialEps: (value: typeof initial) => {
			initial = value;
		},
		setAutoconnect: (value: string) => {
			autoconnect = value;
		},
		failSetter: () => {
			setterFails = true;
		},
		hostReset: (value: typeof hostReset) => {
			hostReset = value;
		},
		serialReset: (value: typeof serialReset) => {
			serialReset = value;
		},
		/** How the module's AT port reacts to a read. */
		port: (value: typeof port) => {
			port = value;
		},
		setSubscriber: (value: string) => {
			subscriber = value;
		},
		/** What ModemManager says now, whatever the last status poll saw. */
		setState: (value: typeof state) => {
			state = value;
		},
		setQmap: (v: number) => {
			qmap = v;
		},
		move: (value: string) => {
			generation = value;
		},
		/** Another SIM, with its own profile, in the same module, which keeps its settings. */
		insert: (value: string) => {
			simId = value;
			autoconnect = "yes";
			generation = `swap-${++swaps}`;
		},
		stale: () => {
			live = false;
		},
		age: (to = 80_000) => {
			now = to;
		},
	};
}
test("QMAP is baselined per unit and reread after USB return; EPS then raw-IP precede readiness", async () => {
	const f = fixture();
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			policy,
			f.current,
			f.deps,
		),
	).toBe("waiting-usb");
	expect(f.calls.indexOf("profile-demote")).toBeLessThan(
		f.calls.indexOf("acquire"),
	);
	expect(f.calls).not.toContain("eps-set");
	expect(f.calls).not.toContain("raw");
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			policy,
			f.current,
			f.deps,
		),
	).toBe("pending");
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			policy,
			f.current,
			f.deps,
		),
	).toBe("waiting-usb");
	expect(f.calls.filter((c) => c === "eps-set")).toHaveLength(1);
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			policy,
			f.current,
			f.deps,
		),
	).toBe("pending");
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			policy,
			f.current,
			f.deps,
		),
	).toBe("ready");
	expect(f.raw()).toBe("Y");
	expect(f.calls.indexOf("host-reset")).toBeLessThan(f.calls.indexOf("raw"));
	const before = f.calls.length;
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			policy,
			f.current,
			f.deps,
		),
	).toBe("ready");
	expect(f.calls.length).toBe(before);
});
/** What the mutation journal made of each transaction: a hold or a release. */
const held = (calls: readonly string[]) =>
	calls.filter((call) => call === "blocked" || call === "confirmed");

test("a failed EPS setter spends the pair's only attempt and is held once", async () => {
	const f = fixture("000000000000002");
	const run = () =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, f.deps);
	f.setQmap(0);
	f.failSetter();
	expect(await run()).toBe("pending");
	expect(await run()).toBe("blocked");
	expect(held(f.calls)).toEqual(["confirmed", "blocked"]);
	// The journal runs nothing more until someone releases the modem. Holding it
	// again on the next poll would leave no way back, so it is dialled as it is.
	expect(await run()).toBe("ready");
	f.move("another-usb-epoch");
	expect(await run()).toBe("pending");
	expect(await run()).toBe("ready");
	expect(held(f.calls).slice(2)).not.toContain("blocked");
	expect(f.calls.filter((c) => c === "eps-set")).toHaveLength(1);
	expect(f.calls).not.toContain("host-reset");
	expect(
		[...f.records.values()].find((record) => record.kind === "eps")?.phase,
	).toBe("blocked");
	// A standing grant is reused: no journal transaction on every poll.
	const before = f.calls.length;
	expect(await run()).toBe("ready");
	expect(f.calls).toHaveLength(before);
});

test("the dial is granted with the EPS settings that could not be aligned, and only then", async () => {
	const f = fixture("000000000000025");
	const sim = {
		simInfo: { "sim.properties.operator-code": "310260" },
		modemInfo: { "modem.3gpp.registration-state": "home" },
	} as never;
	const target = () => ({ ...f.target(), sim });
	const run = () =>
		prepareCellularActivation(UUID, target(), policy, f.current, f.deps);
	const stubs = [
		spyOn(modemReads, "readCellularControlTarget").mockImplementation(
			async () => target(),
		),
		spyOn(modemReads, "cellularTargetPresent").mockImplementation(
			f.deps.present,
		),
		spyOn(modemReads, "readCellularRawIp").mockImplementation(async () =>
			f.raw(),
		),
		spyOn(modemRoster, "getModem").mockReturnValue({
			config: { conn: UUID, autoconfig: true },
		} as never),
		spyOn(modemKeys, "modemStableKeyForId").mockReturnValue(target().key),
		spyOn(defaultCellularPreparationDeps, "fields").mockImplementation(
			f.deps.fields,
		),
		spyOn(defaultCellularPreparationDeps, "intent").mockImplementation(
			f.deps.intent,
		),
	];
	try {
		f.setQmap(0);
		f.failSetter();
		expect(await run()).toBe("pending");
		expect(await run()).toBe("blocked");
		expect(await automaticActivationReady(UUID)).toBe(false);
		expect(await run()).toBe("ready");
		expect(await automaticActivationReady(UUID)).toBe(true);
		f.move("another-usb-epoch");
		expect(await automaticActivationReady(UUID)).toBe(false);
	} finally {
		for (const stub of stubs) stub.mockRestore();
	}
});

test("EPS settings that held although the reset was refused are verified on the next return", async () => {
	const f = fixture("000000000000021");
	const run = () =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, f.deps);
	f.setQmap(0);
	f.hostReset("refused");
	expect(await run()).toBe("pending");
	expect(await run()).toBe("blocked");
	f.move("power-cycled");
	expect(await run()).toBe("pending");
	expect(await run()).toBe("ready");
	expect(
		[...f.records.values()].find((record) => record.kind === "eps")?.phase,
	).toBe("verified");
	expect(f.calls.filter((c) => c === "eps-set")).toHaveLength(1);
});

test("a modem that leaves without answering the EPS reset is waited for, not held", async () => {
	const f = fixture("000000000000022");
	const run = () =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, f.deps);
	f.setQmap(0);
	f.hostReset("leaves-unanswered");
	expect(await run()).toBe("pending");
	expect(await run()).toBe("waiting-usb");
	expect(await run()).toBe("pending");
	expect(await run()).toBe("ready");
	expect(held(f.calls)).not.toContain("blocked");
});

const att = selectSubscription({ homePlmn: "310410" });
if (att.state !== "recognized") throw new Error("Policy fixture");
const T_MOBILE = { simId: "89000000000000000001", policy };
const AT_T = { simId: "89000000000000000002", policy: att.policy };
/** A SIM is put in, then polled until preparation is done or holds the modem. */
async function insertAndPrepare(
	f: ReturnType<typeof fixture>,
	sim: typeof T_MOBILE,
	deps = f.deps,
) {
	f.insert(sim.simId);
	let outcome = "";
	for (let i = 0; i < 8 && outcome !== "ready" && outcome !== "blocked"; i++)
		outcome = await prepareCellularActivation(
			UUID,
			f.target(),
			sim.policy,
			f.current,
			deps,
		);
	return outcome;
}

test("two modems whose SIMs are crossed and put back get their own SIM's EPS settings each time", async () => {
	const one = fixture("000000000000026"),
		two = fixture("000000000000027");
	for (const [first, second] of [
		[T_MOBILE, AT_T],
		[AT_T, T_MOBILE],
		[T_MOBILE, AT_T],
	] as const) {
		for (const [f, sim] of [
			[one, first],
			[two, second],
		] as const) {
			expect(await insertAndPrepare(f, sim)).toBe("ready");
			expect(f.target().initialEps).toEqual({
				apn: sim.policy.apn,
				family: sim.policy.requestFamily,
			});
		}
	}
	for (const f of [one, two]) {
		expect(f.calls.filter((c) => c === "eps-set")).toHaveLength(3);
		expect(held(f.calls)).not.toContain("blocked");
	}
});

test("EPS settings an older build verified are set again after a swap, also when a stream starts first", async () => {
	const f = fixture("000000000000028");
	expect(await insertAndPrepare(f, T_MOBILE)).toBe("ready");
	const key = preparationKey("eps", f.target().equipment, T_MOBILE.simId);
	const verified = f.records.get(key);
	if (verified?.kind !== "eps") throw new Error("Record fixture");
	// Older builds left the attempt marked as spent in a verified record.
	f.records.set(key, { ...verified, attempted: true });
	expect(await insertAndPrepare(f, AT_T)).toBe("ready");
	f.calls.length = 0;
	let busy = false;
	const deps: CellularPreparationDeps = {
		...f.deps,
		write: async (record) => {
			await f.deps.write(record);
			// The Start falls between the decision and the setter.
			if (record.kind === "eps" && record.phase === "awaiting-usb") busy = true;
		},
		busy: () => busy,
	};
	expect(await insertAndPrepare(f, T_MOBILE, deps)).toBe("pending");
	expect(busy).toBe(true);
	expect(f.calls).not.toContain("eps-set");
	busy = false;
	expect(await insertAndPrepare(f, T_MOBILE)).toBe("ready");
	expect(f.calls.filter((c) => c === "eps-set")).toHaveLength(1);
	expect(held(f.calls)).not.toContain("blocked");
});

for (const what of ["cannot be written", "do not hold"] as const) {
	test(`EPS settings that ${what} after a swap back still hold the modem once and are not repeated`, async () => {
		const f = fixture("000000000000029");
		expect(await insertAndPrepare(f, T_MOBILE)).toBe("ready");
		expect(await insertAndPrepare(f, AT_T)).toBe("ready");
		f.calls.length = 0;
		if (what === "cannot be written") f.failSetter();
		const deps: CellularPreparationDeps = {
			...f.deps,
			reset: async (target) => {
				f.setInitialEps({ apn: "broadband", family: "ipv4" });
				return f.deps.reset(target);
			},
		};
		expect(await insertAndPrepare(f, T_MOBILE, deps)).toBe("blocked");
		// Released on the page: dialled with the settings the module has.
		expect(await insertAndPrepare(f, T_MOBILE, deps)).toBe("ready");
		expect(held(f.calls).filter((c) => c === "blocked")).toHaveLength(1);
		expect(f.calls.filter((c) => c === "eps-set")).toHaveLength(1);
	});
}

for (const kept of [true, false]) {
	test(`a QMAP reset that was refused is read again on the next return (${kept ? "the setting held" : "it did not"})`, async () => {
		const f = fixture(kept ? "000000000000023" : "000000000000024");
		const run = () =>
			prepareCellularActivation(UUID, f.target(), undefined, f.current, f.deps);
		f.serialReset("refused");
		await expect(run()).rejects.toThrow("did not retire");
		// Given up at once: the modem is not held a second time for this reset.
		f.age();
		expect(await run()).toBe("ready");
		if (!kept) f.setQmap(1);
		f.move("power-cycled");
		let outcome = await run();
		if (outcome === "pending") outcome = await run();
		expect(outcome).toBe("ready");
		expect(f.calls.filter((c) => c === "qmap-fix")).toHaveLength(1);
		expect(f.calls.filter((c) => c === "serial-reset")).toHaveLength(1);
		expect(held(f.calls)).not.toContain("blocked");
		expect(
			[...f.records.values()].find((record) => record.kind === "qmap")?.phase,
		).toBe(kept ? "verified" : "blocked");
	});
}
test("unqualified carrier, stale generation and unknown firmware dispatch nothing", async () => {
	const f = fixture("000000000000003");
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			{ ...policy, qualified: false },
			f.current,
			f.deps,
		),
	).toBe("preserved");
	expect(
		await prepareCellularActivation(
			UUID,
			{
				...f.target(),
				identity: { ...f.target().identity, firmware: "unknown" },
			},
			policy,
			f.current,
			f.deps,
		),
	).toBe("preserved");
	f.stale();
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			policy,
			f.current,
			f.deps,
		),
	).toBe("pending");
	expect(f.calls).toEqual([]);
});
test("the EPS attempt key follows equipment and SIM, not USB slot", () => {
	expect(preparationKey("eps", "unit-a", "sim-a")).not.toBe(
		preparationKey("eps", "unit-b", "sim-a"),
	);
	expect(preparationKey("eps", "unit-a", "sim-a")).not.toBe(
		preparationKey("eps", "unit-a", "sim-b"),
	);
	expect(preparationKey("eps", "unit-a", "sim-a")).toHaveLength(64);
});

test("a new generic automatic profile delegates APN lookup to verified NM capability", async () => {
	const f = fixture("000000000000004");
	const target = {
		...f.target(),
		identity: {
			model: "DW5821e Snapdragon X20 LTE",
			firmware: "T77W968.F1.0.0.4.2.GC.010\n026",
			mode: "mbim" as const,
		},
	};
	let nmAuto = "no",
		apn = "internet";
	const { newCarrierIntent } = await import("./automatic-carrier-intent.ts");
	const identity = {
		uuid: UUID,
		deviceId: target.deviceId,
		simId: target.simId,
	};
	const deps = {
		...f.deps,
		fields: async () =>
			[
				target.deviceId,
				target.simId,
				nmAuto,
				apn,
				"no",
				`cellular-${UUID}`,
			] as never,
		intent: async () => newCarrierIntent(identity, "automatic"),
		setFields: async (_uuid: string, fields: Record<string, string>) => {
			nmAuto = fields["gsm.auto-config"] ?? nmAuto;
			apn = fields["gsm.apn"] ?? apn;
			return true;
		},
	};
	expect(
		await prepareCellularActivation(UUID, target, undefined, f.current, deps),
	).toBe("ready");
	expect(nmAuto).toBe("yes");
	expect(apn).toBe("");
	expect(f.calls).not.toContain("eps-set");
});

test("a replacement unit never inherits another unit's QMAP readback or baseline", async () => {
	const first = fixture("000000000000005");
	expect(
		await prepareCellularActivation(
			UUID,
			first.target(),
			policy,
			first.current,
			first.deps,
		),
	).toBe("waiting-usb");
	const replacement = fixture("000000000000006");
	replacement.setQmap(0);
	const deps = {
		...replacement.deps,
		read: first.deps.read,
		write: first.deps.write,
	};
	expect(
		await prepareCellularActivation(
			"121ca73b-9f75-42bd-a737-2c447ca44002",
			replacement.target(),
			policy,
			replacement.current,
			deps,
		),
	).toBe("pending");
	expect(
		[...first.records.values()]
			.filter((record) => record.kind === "qmap")
			.map((record) => record.original)
			.sort(),
	).toEqual([0, 1]);
	expect(replacement.calls).toContain("qmap-read");
	expect(replacement.calls).not.toContain("qmap-fix");
});

test("a start during QMAP takeover prevents commands and reset", async () => {
	const f = fixture("000000000000007");
	let busy = false;
	const result = await prepareCellularActivation(
		UUID,
		f.target(),
		policy,
		f.current,
		{
			...f.deps,
			busy: () => busy,
			acquire: async (target) => {
				busy = true;
				return f.deps.acquire(target);
			},
		},
	);
	expect(result).toBe("pending");
	expect(f.calls).not.toContain("qmap-fix");
	expect(f.calls).not.toContain("serial-reset");
	expect(f.calls).toContain("release");
});

// Each asynchronous boundary can let a stream start before the reset.
for (const kind of ["qmap", "eps"] as const) {
	for (const point of ["before-attempt", "attempt-write", "setter"] as const) {
		test(`${kind} retries after a stream starts at ${point} without consuming its attempt`, async () => {
			const f = fixture();
			const run = (deps = f.deps) =>
				prepareCellularActivation(UUID, f.target(), policy, f.current, deps);
			if (kind === "eps") {
				f.setQmap(0);
				expect(await run()).toBe("pending");
			}
			let busy = false;
			const deps: CellularPreparationDeps = {
				...f.deps,
				busy: () => busy,
				write: async (record) => {
					await f.deps.write(record);
					if (
						record.kind === kind &&
						((point === "before-attempt" && record.phase === "baseline") ||
							(point === "attempt-write" && record.phase === "awaiting-usb"))
					)
						busy = true;
				},
				acquire: async (target) => {
					const control = await f.deps.acquire(target);
					return {
						...control,
						disableAutoConnect: async () => {
							const result = await control.disableAutoConnect();
							if (kind === "qmap" && point === "setter") busy = true;
							return result;
						},
					};
				},
				setEps: async (target, desired) => {
					const result = await f.deps.setEps(target, desired);
					if (kind === "eps" && point === "setter") busy = true;
					return result;
				},
			};
			expect(await run(deps)).toBe("pending");
			expect(busy).toBe(true);
			expect(f.calls).not.toContain("serial-reset");
			expect(f.calls).not.toContain("host-reset");
			if (point !== "setter")
				expect(f.calls).not.toContain(kind === "qmap" ? "qmap-fix" : "eps-set");
			expect(
				[...f.records.values()].find((record) => record.kind === kind),
			).toMatchObject({
				phase: "baseline",
				...(kind === "eps" ? { attempted: false } : { original: 1 }),
			});
			if (point === "before-attempt")
				expect(f.calls).not.toContain(`persist-${kind}-awaiting-usb`);
			// No USB reset occurred. The same epoch must remain retryable past 75 s.
			f.age();
			let outcome = await run();
			for (let i = 0; i < 6 && outcome !== "ready"; i++) {
				expect(outcome).not.toBe("blocked");
				outcome = await run();
			}
			expect(outcome).toBe("ready");
			expect(
				[...f.records.values()].find((record) => record.kind === kind)?.phase,
			).toBe("verified");
		});
	}
}

// ModemManager restarted after the modem was read: its number may be another
// modem's by now, so the command is not sent.
for (const command of ["setEps", "reset"] as const) {
	test(`EPS alignment starts again when its ${command === "reset" ? "reset" : "setter"} was not sent, and holds nothing`, async () => {
		const f = fixture("000000000000041");
		const run = (deps = f.deps) =>
			prepareCellularActivation(UUID, f.target(), policy, f.current, deps);
		const record = () =>
			[...f.records.values()].find((entry) => entry.kind === "eps");
		f.setQmap(0);
		expect(await run()).toBe("pending");
		const unsent = { ...f.deps, [command]: async () => undefined };
		expect(await run(unsent)).toBe("pending");
		expect(record()).toMatchObject({ phase: "baseline", attempted: false });
		expect(f.calls).not.toContain("host-reset");
		// Still the same USB epoch: no return is waited for, not even past 75 s.
		f.age();
		let outcome = await run();
		for (let i = 0; i < 6 && outcome !== "ready"; i++) outcome = await run();
		expect(outcome).toBe("ready");
		expect(held(f.calls)).not.toContain("blocked");
		expect(record()?.phase).toBe("verified");
		// A setting that was written is read back, not written once more.
		expect(f.calls.filter((call) => call === "eps-set")).toHaveLength(1);
	});
}

test("a modem that leaves between the EPS setter and the reset spends its attempt", async () => {
	const f = fixture("000000000000042");
	const run = (deps = f.deps) =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, deps);
	f.setQmap(0);
	expect(await run()).toBe("pending");
	const leaves = {
		...f.deps,
		reset: async () => {
			f.move("left-on-its-own");
			return undefined;
		},
	};
	expect(await run(leaves)).toBe("waiting-usb");
	expect(
		[...f.records.values()].find((record) => record.kind === "eps"),
	).toMatchObject({ phase: "awaiting-usb", attempted: true });
	expect(held(f.calls)).not.toContain("blocked");
});

// A profile created with the provider database's APN keeps a pending automatic
// intent expecting that APN, with a provenance record beside it, and no
// carrier table row selects its SIM (`apn-provenance.ts`).
async function databaseProfile(opts: {
	intent: "database" | "carrier-applied";
	provenance: boolean;
	birth?: boolean;
}) {
	const f = fixture("000000000000011");
	const { newCarrierIntent } = await import("./automatic-carrier-intent.ts");
	const { databaseApnIntent, newApnProvenance } = await import(
		"./apn-provenance.ts"
	);
	const target = f.target();
	const identity = {
		uuid: UUID,
		deviceId: target.deviceId,
		simId: target.simId,
	};
	let autoconnect = "yes",
		nmAuto = "no",
		apn = "web",
		readsRecord = opts.provenance;
	const deps: CellularPreparationDeps = {
		...f.deps,
		fields: async () =>
			[
				target.deviceId,
				target.simId,
				nmAuto,
				apn,
				autoconnect,
				opts.birth ? `cellular-${UUID}` : "gsm",
			] as never,
		setFields: async (_uuid, fields) => {
			f.calls.push(
				fields["gsm.auto-config"] ? "generic-lookup" : "profile-demote",
			);
			autoconnect = fields["connection.autoconnect"] ?? autoconnect;
			nmAuto = fields["gsm.auto-config"] ?? nmAuto;
			apn = fields["gsm.apn"] ?? apn;
			return true;
		},
		intent: async () =>
			opts.intent === "database"
				? databaseApnIntent(identity, "web")
				: newCarrierIntent(identity, "automatic", "web"),
		provenance: async () =>
			readsRecord ? newApnProvenance(identity, "web", "23217") : undefined,
	};
	return {
		f,
		deps,
		apn: () => apn,
		autoconnect: () => autoconnect,
		olderBuild: () => {
			readsRecord = false;
		},
	};
}

test("a provider database APN keeps QMAP and raw-IP preparation with no carrier row", async () => {
	const { f, deps, apn } = await databaseProfile({
		intent: "database",
		provenance: true,
	});
	const run = () =>
		prepareCellularActivation(UUID, f.target(), undefined, f.current, deps);
	expect(await run()).toBe("waiting-usb");
	expect(f.calls).toContain("qmap-fix");
	expect(f.calls.indexOf("profile-demote")).toBeLessThan(
		f.calls.indexOf("acquire"),
	);
	expect(await run()).toBe("pending");
	expect(await run()).toBe("ready");
	expect(f.raw()).toBe("Y");
	// No carrier row: the initial EPS bearer is not the database's to set.
	expect(f.calls).not.toContain("eps-set");
	expect(apn()).toBe("web");
});

test("a backend that never reads the record finishes the preparation this one began", async () => {
	// This build disarms the profile and persists its baseline, then the other
	// OS slot's older backend boots: it sees only the pending intent and must
	// take the persisted, disarmed profile on to readiness rather than strand it.
	const { f, deps, autoconnect, olderBuild } = await databaseProfile({
		intent: "database",
		provenance: true,
	});
	const run = () =>
		prepareCellularActivation(UUID, f.target(), undefined, f.current, deps);
	expect(await run()).toBe("waiting-usb");
	expect(autoconnect()).toBe("no");
	expect(
		[...f.records.values()].some((record) => record.kind === "profile"),
	).toBe(true);
	olderBuild();
	expect(await run()).toBe("pending");
	expect(await run()).toBe("ready");
	expect(f.raw()).toBe("Y");
	expect(autoconnect()).toBe("no");
});

test("a carrier table APN whose row is no longer selected stays preserved", async () => {
	const { f, deps } = await databaseProfile({
		intent: "carrier-applied",
		provenance: false,
	});
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			undefined,
			f.current,
			deps,
		),
	).toBe("preserved");
	expect(f.calls).not.toContain("acquire");
});

test("a profile born under preparation keeps its database APN", async () => {
	const { f, deps, apn } = await databaseProfile({
		intent: "database",
		provenance: true,
		birth: true,
	});
	expect(
		await prepareCellularActivation(
			UUID,
			f.target(),
			undefined,
			f.current,
			deps,
		),
	).toBe("waiting-usb");
	expect(f.calls).not.toContain("generic-lookup");
	expect(apn()).toBe("web");
});

/** One modem as the status poll meets it, over the production entry point. */
function onThePoll(
	f: ReturnType<typeof fixture>,
	model: "RM520N-GL" | "DW5821e" = "RM520N-GL",
) {
	const status = { connection: "registered" };
	let number = 1;
	const target = () => ({
		...f.target(),
		id: number,
		sim: {
			simInfo: { "sim.properties.operator-code": "310260" },
			modemInfo: { "modem.3gpp.registration-state": "home" },
		} as never,
		...(model === "DW5821e"
			? {
					identity: {
						model: "DW5821e Snapdragon X20 LTE",
						firmware: "T77W968.F1.0.0.4.2.GC.010\n026",
						mode: "mbim" as const,
					},
				}
			: {}),
	});
	let reads = 0;
	const replaced = [
		"state",
		"present",
		"acquire",
		"raw",
		"writeRaw",
		"setEps",
		"reset",
		"read",
		"write",
		"fields",
		"setFields",
		"intent",
		"provenance",
		"journal",
		"now",
		"autoConfigSupported",
	] as const;
	const stubs = [
		spyOn(modemRoster, "getModemIds").mockImplementation(() => [number]),
		spyOn(modemRoster, "getModem").mockReturnValue({
			status,
			ifname: target().ifname,
			config: { conn: UUID, autoconfig: true },
		} as never),
		spyOn(modemKeys, "modemStableKeyForId").mockReturnValue(target().key),
		spyOn(modemReads, "readCellularControlTarget").mockImplementation(
			async (id) => {
				reads++;
				return id === number ? target() : undefined;
			},
		),
		spyOn(modemReads, "cellularTargetPresent").mockImplementation(
			f.deps.present,
		),
		spyOn(modemReads, "readCellularRawIp").mockImplementation(async () =>
			f.raw(),
		),
		...replaced.map((name) =>
			spyOn(defaultCellularPreparationDeps, name).mockImplementation(
				f.deps[name] as never,
			),
		),
	];
	return {
		status,
		key: target().key,
		reads: () => reads,
		/** Prepared with no stream running, as after the box's first start. */
		prepare: async () => {
			for (let i = 0; i < 8 && !(await automaticActivationReady(UUID)); i++)
				await runCellularPreparation(() => false);
			expect(await automaticActivationReady(UUID)).toBe(true);
		},
		/** The next status poll of an idle box, 30 s later. */
		next: async () => {
			f.age(f.deps.now() + 30_000);
			await runCellularPreparation(() => false);
		},
		/** ModemManager lists the modem anew, which stayed on USB. */
		renumber: (value: number) => {
			number = value;
			f.calls.length = 0;
		},
		/** The same module, SIM and port in a new USB generation. */
		comeBack: () => {
			f.move("returned-during-the-stream");
			f.setRaw("N");
			f.calls.length = 0;
		},
		/**
		 * Our service restarts while the modem stays connected: its grant is gone,
		 * the records are not. The spacing of the looks outlives a test, so each
		 * one takes a modem number of its own.
		 */
		restart: async (value: number) => {
			await prepareCellularActivation(
				UUID,
				f.target(),
				{ ...policy, qualified: false },
				f.current,
				f.deps,
			);
			number = value;
			status.connection = "connected";
			f.calls.length = 0;
		},
		restore: () => {
			for (const stub of stubs) stub.mockRestore();
		},
	};
}
const forget = (
	f: ReturnType<typeof fixture>,
	kind: PreparationRecord["kind"],
) => {
	for (const [key, record] of f.records)
		if (record.kind === kind) f.records.delete(key);
};

for (const model of ["RM520N-GL", "DW5821e"] as const) {
	test(`a prepared ${model} that ModemManager numbers anew may be dialled again`, async () => {
		const f = fixture("000000000000041");
		const poll = onThePoll(f, model);
		try {
			f.setQmap(0);
			await poll.prepare();
			poll.renumber(2);
			expect(await automaticActivationReady(UUID)).toBe(false);
			await poll.next();
			expect(await automaticActivationReady(UUID)).toBe(true);
			// The module keeps what was verified: its port is not opened again.
			expect(f.calls).toEqual([]);
		} finally {
			poll.restore();
		}
	});

	test(`a prepared ${model} that comes back while a stream runs may be dialled again`, async () => {
		const f = fixture("000000000000031");
		const poll = onThePoll(f, model);
		try {
			f.setQmap(0);
			await poll.prepare();
			poll.comeBack();
			expect(await automaticActivationReady(UUID)).toBe(false);
			await runCellularPreparation(() => true);
			expect(await automaticActivationReady(UUID)).toBe(true);
			// Nothing went to the module or its profile, and nothing was journaled:
			// only the host's own interface was set again.
			expect(f.calls.filter((call) => !call.startsWith("persist-raw"))).toEqual(
				model === "RM520N-GL" ? ["raw"] : [],
			);
			// The end of the stream does not cut the link for another readback.
			f.calls.length = 0;
			await runCellularPreparation(() => false);
			expect(f.calls).toEqual([]);
			expect(await automaticActivationReady(UUID)).toBe(true);
		} finally {
			poll.restore();
		}
	});

	test(`a prepared ${model} that is connected when our service restarts during a stream may be reconnected`, async () => {
		const f = fixture("000000000000036");
		const poll = onThePoll(f, model);
		try {
			f.setQmap(0);
			await poll.prepare();
			await poll.restart(model === "RM520N-GL" ? 36 : 37);
			expect(await automaticActivationReady(UUID)).toBe(false);
			await runCellularPreparation(() => true);
			expect(await automaticActivationReady(UUID)).toBe(true);
			// With its grant it is not looked at again, and nothing was written.
			f.age(3_600_000);
			const before = poll.reads();
			await runCellularPreparation(() => true);
			expect(poll.reads()).toBe(before);
			expect(f.calls).toEqual([]);
		} finally {
			poll.restore();
		}
	});
}

for (const [what, change, afterwards] of [
	[
		"whose QMAP setting was never read back",
		(f) => forget(f, "qmap"),
		"prepared",
	],
	[
		"whose QMAP change was not verified yet",
		(f) => {
			for (const [key, record] of f.records)
				if (record.kind === "qmap")
					f.records.set(key, { ...record, phase: "awaiting-usb" });
		},
		"prepared",
	],
	[
		"whose initial EPS settings are another carrier's",
		(f) => {
			forget(f, "eps");
			f.setInitialEps({ apn: "foreign.invalid", family: "ipv4" });
		},
		"prepared",
	],
	[
		"whose profile NetworkManager still dials",
		(f) => f.setAutoconnect("yes"),
		"prepared",
	],
	[
		"whose profile was never taken over",
		(f) => forget(f, "profile"),
		"left alone",
	],
] satisfies [
	string,
	(f: ReturnType<typeof fixture>) => void,
	"prepared" | "left alone",
][]) {
	test(`a modem ${what} waits for the end of the stream`, async () => {
		const f = fixture("000000000000032");
		const poll = onThePoll(f);
		try {
			f.setQmap(0);
			await poll.prepare();
			poll.comeBack();
			change(f);
			await runCellularPreparation(() => true);
			expect(f.calls).toEqual([]);
			expect(await automaticActivationReady(UUID)).toBe(false);
			for (let i = 0; i < 6; i++) await runCellularPreparation(() => false);
			expect(await automaticActivationReady(UUID)).toBe(
				afterwards === "prepared",
			);
		} finally {
			poll.restore();
		}
	});
}

test("a modem released with the EPS settings it has is dialled with them during a stream too", async () => {
	const f = fixture("000000000000033");
	const poll = onThePoll(f);
	try {
		f.setQmap(0);
		f.failSetter();
		await poll.prepare();
		poll.comeBack();
		await runCellularPreparation(() => true);
		expect(await automaticActivationReady(UUID)).toBe(true);
		expect(f.calls).not.toContain("eps-set");
		expect(f.calls).not.toContain("armed");
	} finally {
		poll.restore();
	}
});

for (const change of ["number", "subscriber", "registration"] as const) {
	test(`a connected modem renews its grant when its ${change} changes during a stream`, async () => {
		const f = fixture("000000000000088");
		const poll = onThePoll(f);
		let token = Symbol();
		const registration = spyOn(
			modemRoster,
			"modemRegistrationToken",
		).mockImplementation(() => token);
		try {
			f.setQmap(0);
			await poll.prepare();
			if (change === "subscriber") f.setSubscriber("");
			await poll.restart(
				change === "number" ? 88 : change === "subscriber" ? 92 : 93,
			);
			await runCellularPreparation(() => true);
			expect(await automaticActivationReady(UUID)).toBe(true);
			if (change === "number") poll.renumber(89);
			if (change === "subscriber") f.setSubscriber("000000000000001");
			if (change === "registration") token = Symbol();
			f.age(30_000);
			const before = poll.reads();
			await runCellularPreparation(() => true);
			expect(poll.reads()).toBeGreaterThan(before);
			expect(await automaticActivationReady(UUID)).toBe(true);
			expect(f.calls).toEqual([]);
		} finally {
			registration.mockRestore();
			poll.restore();
		}
	});
}

test("connected renewal waits until pending dials have run", async () => {
	const f = fixture("000000000000090");
	const poll = onThePoll(f);
	try {
		f.setQmap(0);
		await poll.prepare();
		await poll.restart(90);
		const before = poll.reads();
		await runCellularPreparation(() => true, [], "before-dials");
		expect(poll.reads()).toBe(before);
		await runCellularPreparation(() => true, [], "after-dials");
		expect(await automaticActivationReady(UUID)).toBe(true);
		expect(f.calls).toEqual([]);
	} finally {
		poll.restore();
	}
});

test("a blocked modem cannot renew or spend its dial grant", async () => {
	const f = fixture("000000000000091");
	const poll = onThePoll(f);
	const block = () =>
		setMutationBlocks([
			{
				stableKey: poll.key,
				refusal: "mutation_blocked",
				blocksStreaming: false,
			},
		]);
	try {
		f.setQmap(0);
		await poll.prepare();
		block();
		expect(await automaticActivationReady(UUID)).toBe(false);
		await poll.restart(91);
		await runCellularPreparation(() => true);
		setMutationBlocks([]);
		expect(await automaticActivationReady(UUID)).toBe(false);
		await runCellularPreparation(() => true);
		expect(await automaticActivationReady(UUID)).toBe(true);
	} finally {
		setMutationBlocks([]);
		poll.restore();
	}
});

test("a connected modem that was given its grant is not even read while a stream runs", async () => {
	const f = fixture("000000000000034");
	const poll = onThePoll(f);
	try {
		f.setQmap(0);
		await poll.prepare();
		poll.comeBack();
		poll.status.connection = "connected";
		const before = poll.reads();
		await runCellularPreparation(() => true);
		expect(poll.reads()).toBe(before);
		expect(f.calls).toEqual([]);
	} finally {
		poll.restore();
	}
});

test("raw-IP is not set on a connected modem while a stream runs", async () => {
	const f = fixture("000000000000038");
	const poll = onThePoll(f);
	try {
		f.setQmap(0);
		await poll.prepare();
		await poll.restart(38);
		f.setRaw("N");
		await runCellularPreparation(() => true);
		// Setting it takes the link down that may carry the stream.
		expect(f.calls).toEqual([]);
		expect(f.raw()).toBe("N");
		expect(await automaticActivationReady(UUID)).toBe(false);
	} finally {
		poll.restore();
	}
});

test("a connected modem without completed records is looked at ever more rarely while a stream runs", async () => {
	const f = fixture("000000000000039");
	const poll = onThePoll(f);
	try {
		f.setQmap(0);
		await poll.prepare();
		await poll.restart(39);
		forget(f, "qmap");
		const minutes: number[] = [];
		for (let i = 0; i <= 120; i++) {
			f.age(i * 30_000);
			const before = poll.reads();
			await runCellularPreparation(() => true);
			if (poll.reads() > before) minutes.push(i / 2);
		}
		expect(minutes).toEqual([0, 0.5, 1.5, 3, 6, 11.5, 22.5, 37.5, 52.5]);
		expect(f.calls).toEqual([]);
		expect(await automaticActivationReady(UUID)).toBe(false);
	} finally {
		poll.restore();
	}
});

test("raw-IP is not set during a stream while another change holds the modem", async () => {
	const f = fixture("000000000000035");
	const poll = onThePoll(f);
	try {
		f.setQmap(0);
		await poll.prepare();
		poll.comeBack();
		const save = tryAcquireModemMutation(poll.key);
		if (!save.admitted) throw new Error("The fixture's lease was refused");
		try {
			await runCellularPreparation(() => true);
			expect(f.raw()).toBe("N");
			expect(await automaticActivationReady(UUID)).toBe(false);
		} finally {
			save.lease.release();
		}
		await runCellularPreparation(() => true);
		expect(f.raw()).toBe("Y");
		expect(await automaticActivationReady(UUID)).toBe(true);
	} finally {
		poll.restore();
	}
});

const acquired = (f: ReturnType<typeof fixture>) =>
	f.calls.filter((call) => call === "acquire").length;

for (const port of ["silent", "garbled"] as const) {
	test(`a QMAP setting that a ${port} port does not tell holds nothing and is read again`, async () => {
		const f = fixture(
			port === "silent" ? "000000000000041" : "000000000000042",
		);
		const poll = onThePoll(f);
		try {
			f.setQmap(0);
			await poll.prepare();
			poll.comeBack();
			f.port(port);
			await poll.next();
			await poll.next();
			expect(acquired(f)).toBe(2);
			// Unknown is not prepared: nobody dials it.
			expect(await automaticActivationReady(UUID)).toBe(false);
			f.port("answers");
			for (let i = 0; i < 3; i++) await poll.next();
			expect(await automaticActivationReady(UUID)).toBe(true);
			expect(f.calls).not.toContain("armed");
		} finally {
			poll.restore();
		}
	});
}

test("a port that never answers is read ever more rarely, and at once when the SIM or the modem comes back", async () => {
	const f = fixture("000000000000043");
	const poll = onThePoll(f);
	try {
		f.setQmap(0);
		await poll.prepare();
		poll.comeBack();
		f.port("silent");
		const minutes: number[] = [];
		for (let i = 1; i <= 120; i++) {
			const before = acquired(f);
			await poll.next();
			if (acquired(f) > before) minutes.push(i / 2);
		}
		expect(minutes).toEqual([0.5, 1, 2, 3.5, 6.5, 12, 23, 38, 53]);
		for (const change of [
			() => f.setSubscriber("000000000000002"),
			() => f.move("power-cycled"),
		]) {
			change();
			const before = acquired(f);
			await poll.next();
			expect(acquired(f)).toBe(before + 1);
		}
	} finally {
		poll.restore();
	}
});

/** The real leases and the real journal, in a directory of its own. */
async function realLeases(f: ReturnType<typeof fixture>) {
	const dir = await mkdtemp(join(tmpdir(), "cellular-preparation-"));
	const reset = () => {
		resetMutationJournalDeps();
		resetMutationCaptureDeps();
		resetMutationBlockDeps();
		resetLifecycleInterlock();
		resetRecoveryBarrier();
	};
	reset();
	setMutationJournalDeps({ dir });
	setMutationCaptureDeps({ enumerate: async () => [] });
	setMutationBlockDeps({
		presentStableKeys: async () => new Set([f.target().key]),
	});
	const deps: CellularPreparationDeps = {
		...f.deps,
		journal: withJournaledModemMutation,
		background: withBackgroundModemLease,
	};
	return {
		deps,
		entry: async () => (await readMutationEntry(f.target().key))?.state,
		restore: async () => {
			reset();
			await rm(dir, { recursive: true, force: true });
		},
	};
}

for (const change of ["works", "fails"] as const) {
	test(`the durable journal is armed after the QMAP read and before the change, which ${change}`, async () => {
		const f = fixture(
			change === "works" ? "000000000000044" : "000000000000045",
		);
		const leases = await realLeases(f);
		const seen: unknown[] = [];
		const deps: CellularPreparationDeps = {
			...leases.deps,
			acquire: async (target) => {
				const control = await f.deps.acquire(target);
				return {
					...control,
					readAutoConnect: async () => {
						seen.push(await leases.entry());
						return control.readAutoConnect();
					},
					disableAutoConnect: async () => {
						seen.push(await leases.entry());
						return change === "works" && control.disableAutoConnect();
					},
				};
			},
		};
		const run = () =>
			prepareCellularActivation(UUID, f.target(), policy, f.current, deps);
		try {
			expect(await run()).toBe(change === "works" ? "waiting-usb" : "blocked");
			expect(seen).toEqual([undefined, "executing"]);
			expect(await leases.entry()).toBe(
				change === "works" ? undefined : "failed",
			);
			// A change that failed holds the modem: nothing more is read or sent.
			f.move("power-cycled");
			expect(await run()).toBe("pending");
			expect(acquired(f)).toBe(change === "works" ? 2 : 1);
			expect(f.calls.filter((call) => call === "release")).toHaveLength(
				acquired(f),
			);
		} finally {
			await leases.restore();
		}
	});
}

/** Whether a stream would be let in now. Its admission ends at once. */
const startAdmitted = () => {
	const start = tryAcquireLifecycle("streaming");
	if (start.admitted) start.lease.release();
	return start.admitted;
};

test("a stream may start while a port that does not answer is read", async () => {
	const f = fixture("000000000000048");
	const leases = await realLeases(f);
	const { key } = f.target();
	const starts: boolean[] = [];
	const run = () =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, {
			...leases.deps,
			acquire: async (target) => {
				starts.push(startAdmitted());
				// Reserved all the same: nobody else changes the modem meanwhile.
				expect(tryAcquireModemMutation(key)).toMatchObject({
					refusal: "mutation_in_progress",
				});
				const control = await f.deps.acquire(target);
				return {
					...control,
					readAutoConnect: async () => {
						starts.push(startAdmitted());
						return control.readAutoConnect();
					},
				};
			},
		});
	try {
		// No answer to the first command, then on a later poll to the second one.
		f.port("silent");
		await expect(run()).rejects.toThrow("Synthetic silence");
		f.age();
		f.port("garbled");
		expect(await run()).toBe("pending");
		expect(starts).toEqual([true, true, true]);
		expect(isModemMutationHeld(key)).toBe(false);
		expect(await leases.entry()).toBeUndefined();
	} finally {
		await leases.restore();
	}
});

for (const stream of ["is being let in", "runs"] as const) {
	test(`nothing is changed when a stream ${stream} since the port was read`, async () => {
		const f = fixture(
			stream === "runs" ? "000000000000049" : "000000000000050",
		);
		const leases = await realLeases(f);
		let running = false;
		let start: LifecycleLease | undefined;
		const heldAtRelease: boolean[] = [];
		const run = (deps: Partial<CellularPreparationDeps> = {}) =>
			prepareCellularActivation(UUID, f.target(), policy, f.current, {
				...leases.deps,
				busy: () => running,
				...deps,
			});
		try {
			expect(
				await run({
					acquire: async (target) => {
						const control = await f.deps.acquire(target);
						return {
							...control,
							readAutoConnect: async () => {
								const admission = tryAcquireLifecycle("streaming");
								if (!admission.admitted) throw new Error(admission.refusal);
								start = admission.lease;
								if (stream === "runs") {
									start.release();
									running = true;
								}
								return control.readAutoConnect();
							},
							close: async () => {
								heldAtRelease.push(isModemMutationHeld(f.target().key));
								await control.close();
							},
						};
					},
				}),
			).toBe("pending");
			expect(f.calls.slice(f.calls.indexOf("acquire"))).toEqual([
				"acquire",
				"qmap-read",
				"persist-qmap-baseline",
				"release",
			]);
			// ModemManager has the modem back before anyone else may change it.
			expect(heldAtRelease).toEqual([true]);
			expect(await leases.entry()).toBeUndefined();
			start?.release();
			running = false;
			expect(await run()).toBe("waiting-usb");
		} finally {
			await leases.restore();
		}
	});
}

test("the profile is not changed when a stream runs since it was read", async () => {
	const f = fixture("000000000000053");
	let running = false;
	expect(
		await prepareCellularActivation(UUID, f.target(), policy, f.current, {
			...f.deps,
			busy: () => running,
			write: async (record) => {
				running = true;
				await f.deps.write(record);
			},
		}),
	).toBe("pending");
	expect(f.calls).toEqual(["persist-profile-baseline"]);
});

test("a journal that does not commit hands the modem back while it is still reserved", async () => {
	const f = fixture("000000000000054");
	const leases = await realLeases(f);
	const heldAtRelease: boolean[] = [];
	const run = () =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, {
			...leases.deps,
			acquire: async (target) => {
				const control = await f.deps.acquire(target);
				return {
					...control,
					close: async () => {
						heldAtRelease.push(isModemMutationHeld(f.target().key));
						await control.close();
					},
				};
			},
		});
	try {
		f.setQmap(0);
		expect(await run()).toBe("pending");
		f.move("power-cycled");
		f.setQmap(1);
		setMutationJournalDeps({ dir: "/dev/null/journal" });
		expect(await run()).toBe("pending");
		expect(f.calls).not.toContain("qmap-fix");
		expect(heldAtRelease).toEqual([true, true]);
		expect(isModemMutationHeld(f.target().key)).toBe(false);
	} finally {
		await leases.restore();
	}
});

test("no stream starts while a setting is written or the module reset", async () => {
	const f = fixture("000000000000051");
	const leases = await realLeases(f);
	const starts: Record<string, boolean> = {};
	const during =
		<A extends unknown[], R>(what: string, effect: (...args: A) => R) =>
		(...args: A) => {
			starts[what] = startAdmitted();
			return effect(...args);
		};
	try {
		let outcome = "";
		for (let i = 0; i < 8 && outcome !== "ready"; i++)
			outcome = await prepareCellularActivation(
				UUID,
				f.target(),
				policy,
				f.current,
				{
					...leases.deps,
					setFields: during("profile", f.deps.setFields),
					acquire: async (target) => {
						const control = await f.deps.acquire(target);
						return {
							...control,
							disableAutoConnect: during("QMAP", control.disableAutoConnect),
							reset: during("QMAP reset", control.reset),
						};
					},
					setEps: during("EPS", f.deps.setEps),
					reset: during("EPS reset", f.deps.reset),
				},
			);
		expect(outcome).toBe("ready");
		expect(starts).toEqual({
			profile: false,
			QMAP: false,
			"QMAP reset": false,
			EPS: false,
			"EPS reset": false,
		});
	} finally {
		await leases.restore();
	}
});

test("no stream starts while a connected modem is read, which ends its connection", async () => {
	const f = fixture("000000000000052");
	const leases = await realLeases(f);
	const starts: boolean[] = [];
	const run = (streaming: boolean) =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, {
			...leases.deps,
			busy: () => streaming,
			acquire: async (target) => {
				starts.push(startAdmitted());
				return f.deps.acquire(target);
			},
		});
	f.setQmap(0);
	f.setState("connected");
	try {
		expect(await run(false)).toBe("pending");
		// Nor is it read again while a stream runs, which may use it.
		f.move("power-cycled");
		expect(await run(true)).toBe("pending");
		expect(starts).toEqual([false]);
		expect(await leases.entry()).toBeUndefined();
	} finally {
		await leases.restore();
	}
});

for (const state of ["connected", "connecting"] as const) {
	test(`a modem that is ${state} since the last status poll is left alone once a stream is being let in`, async () => {
		const f = fixture(
			state === "connected" ? "000000000000055" : "000000000000056",
		);
		const leases = await realLeases(f);
		const { key, equipment } = f.target();
		const roster = spyOn(modemRoster, "getModem").mockReturnValue({
			status: { connection: "registered" },
		} as never);
		let start: LifecycleLease | undefined;
		const run = (deps: Partial<CellularPreparationDeps> = {}) =>
			prepareCellularActivation(UUID, f.target(), policy, f.current, {
				...leases.deps,
				...deps,
			});
		f.setQmap(0);
		f.setState(state);
		try {
			expect(
				await run({
					read: async (record) => {
						if (record === preparationKey("qmap", equipment)) {
							const admission = tryAcquireLifecycle("streaming");
							if (!admission.admitted) throw new Error(admission.refusal);
							start = admission.lease;
						}
						return f.deps.read(record);
					},
				}),
			).toBe("pending");
			expect(start).toBeDefined();
			expect(f.calls).not.toContain("acquire");
			expect(isModemMutationHeld(key)).toBe(false);
			// No answer was waited for, so the next idle poll reads at once.
			start?.release();
			expect(await run()).toBe("pending");
			expect(f.calls).toContain("qmap-read");
		} finally {
			roster.mockRestore();
			await leases.restore();
		}
	});
}

test("a modem whose state ModemManager does not tell is left alone until the next poll", async () => {
	const f = fixture("000000000000057");
	const run = () =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, f.deps);
	f.setQmap(0);
	f.setState(undefined);
	expect(await run()).toBe("pending");
	expect(f.calls).not.toContain("acquire");
	expect(held(f.calls)).not.toContain("blocked");
	f.setState("registered");
	expect(await run()).toBe("pending");
	expect(f.calls).toContain("qmap-read");
});

test("a journal that does not commit lets the modem go before anything is written", async () => {
	const f = fixture("000000000000046");
	const run = (deps = f.deps) =>
		prepareCellularActivation(UUID, f.target(), policy, f.current, deps);
	f.setQmap(0);
	expect(await run()).toBe("pending");
	f.move("power-cycled");
	f.setQmap(1);
	f.calls.length = 0;
	expect(
		await run({
			...f.deps,
			journal: async (_key, _kind, preState) => {
				const prepared =
					typeof preState === "function" ? await preState() : undefined;
				return prepared && "value" in prepared
					? { ok: true, value: prepared.value }
					: { ok: false, refusal: "mutation_blocked" };
			},
		}),
	).toBe("pending");
	expect(f.calls).toEqual(["acquire", "qmap-read", "release"]);
});

for (const [what, target, deps] of [
	["initial EPS settings that cannot be read", { initialEps: undefined }, {}],
	["raw-IP that cannot be read", {}, { raw: async () => undefined }],
	["raw-IP that cannot be set", {}, { writeRaw: async () => false }],
] satisfies [
	string,
	Partial<CellularControlTarget>,
	Partial<CellularPreparationDeps>,
][]) {
	test(`${what} keep the modem waiting without holding it`, async () => {
		const f = fixture("000000000000047");
		f.setQmap(0);
		f.setInitialEps({ apn: "broadband", family: "ipv4" });
		const run = (missing: boolean) =>
			prepareCellularActivation(
				UUID,
				{ ...f.target(), ...(missing ? target : {}) },
				att.policy,
				f.current,
				{ ...f.deps, ...(missing ? deps : {}) },
			);
		for (let i = 0; i < 3; i++) expect(await run(true)).toBe("pending");
		expect(held(f.calls)).not.toContain("blocked");
		expect(await run(false)).toBe("ready");
	});
}
