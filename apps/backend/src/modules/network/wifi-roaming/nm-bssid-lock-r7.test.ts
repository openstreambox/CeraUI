/*
  The actuator with the r7 backend against a model of NetworkManager with the BSSID lock patch
  (tests/helpers/nm-bssid-lock-model.ts). The model keeps its own literals for
  every key, flag and type, so these tests also check the wire format.
*/
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DbusValue, MethodCall } from "@ceralive/modem-control/transport";

import {
	appliedBssid,
	appliedUserData,
	type ModelDevice,
	NmBssidLockModel,
	type Settings,
} from "../../../tests/helpers/nm-bssid-lock-model.ts";
import {
	type ActuatorRequest,
	createNmActuator,
	FENCE_MARGIN_MS,
	type NmActuator,
	type PendingRequest,
	type RadioIdentity,
	SETTLE_BOUND_MS,
} from "./nm-actuator.ts";
import {
	buildReapplySettings,
	classifyReplyError,
	createR7Backend,
	type R7Backend,
	type R7Correlation,
	type R7Observation,
	type R7State,
	REAPPLY_FLAGS,
} from "./nm-bssid-lock-r7.ts";

const INSTANCE = "0a1b2c3d4e5f6071";
const OTHER = "ffffeeeeddddcccc";
const A = "0A:00:00:00:00:0A";
const B = "0A:00:00:00:00:0B";
const C = "0A:00:00:00:00:0C";
const DEV0 = "/org/freedesktop/NetworkManager/Devices/4";
type Actuator = NmActuator<R7State, R7Observation>;
const KEY0 = {
	daemon: ":1.7@812:4711",
	device: "/org/freedesktop/NetworkManager/Devices/4",
};
const DEV1 = "/org/freedesktop/NetworkManager/Devices/5";
const ID0: RadioIdentity = {
	ifname: "wlan0",
	ifindex: 5,
	permMac: "02:00:00:00:00:01",
};
const ID1: RadioIdentity = {
	ifname: "wlan1",
	ifindex: 6,
	permMac: "02:00:00:00:00:02",
};

/** Every member the actuator may call. */
const ALLOWED = new Set([
	"org.freedesktop.DBus.GetNameOwner",
	"org.freedesktop.DBus.GetConnectionUnixProcessID",
	"org.freedesktop.NetworkManager.GetDevices",
	"org.freedesktop.DBus.Properties.Get",
	"org.freedesktop.DBus.Properties.GetAll",
	"org.freedesktop.NetworkManager.Device.GetAppliedConnection",
	"org.freedesktop.NetworkManager.Device.Reapply",
	"org.freedesktop.NetworkManager.Device.Wireless.RequestScan",
]);

let nm: NmBssidLockModel;
let act: Actuator;
let backend: R7Backend;
let dev0: ModelDevice;
let dev1: ModelDevice;

function setup(): void {
	nm = new NmBssidLockModel();
	dev0 = nm.addDevice({
		path: DEV0,
		iface: ID0.ifname,
		permMac: ID0.permMac,
		ifindex: ID0.ifindex,
		aps: [{ bssid: A }, { bssid: B }, { bssid: C }],
		on: A,
	});
	dev1 = nm.addDevice({
		path: DEV1,
		iface: ID1.ifname,
		permMac: ID1.permMac,
		ifindex: ID1.ifindex,
		aps: [{ bssid: A }, { bssid: B }],
		on: A,
	});
	backend = createR7Backend({
		transport: nm.transport,
		instance: INSTANCE,
		boottimeMs: () => nm.now,
		readIfindex: (n) => nm.sysfsIfindex(n),
		readProcessStart: (pid) => nm.processStarts.get(pid) ?? null,
	});
	act = createNmActuator({ backend, boottimeMs: () => nm.now });
}

beforeEach(setup);
afterEach(() => {
	// Invariant 1: only the listed members, and no protocol misuse.
	for (const c of nm.calls)
		expect(ALLOWED.has(`${c.interface}.${c.member}`)).toBe(true);
	expect(nm.violations).toEqual([]);
	act.dispose();
});

function otherActuator(): Actuator {
	return createNmActuator({
		backend: createR7Backend({
			transport: nm.transport,
			instance: OTHER,
			boottimeMs: () => nm.now,
			readIfindex: (n) => nm.sysfsIfindex(n),
			readProcessStart: (pid) => nm.processStarts.get(pid) ?? null,
		}),
		boottimeMs: () => nm.now,
	});
}

async function mustRead(
	id: RadioIdentity = ID0,
	opts?: { expectAp?: string },
): Promise<R7State> {
	const r = await act.read(id, opts);
	if (!r.ok) throw new Error(`read failed: ${r.reason} ${r.detail ?? ""}`);
	return r.read;
}

function mustSend(read: R7State, req: ActuatorRequest): PendingRequest {
	const s = act.send(read, req);
	if (!s.ok) throw new Error(`send refused: ${s.reason}`);
	return s.pending;
}

/** Send, then settle on the reply and an ordered lock read. */
async function sendSettled(read: R7State, req: ActuatorRequest) {
	const p = mustSend(read, req);
	await p.reply;
	const s = act.settle(p, { observation: await snapshot(read) });
	if (s.state === "pending") throw new Error("did not settle");
	return { pending: p, settlement: s };
}

async function snapshot(read: R7State) {
	const s = await act.observe(read);
	if (!s) throw new Error("no lock state");
	return s;
}

const reapplies = () => nm.calls.filter((c) => c.member === "Reapply");
const lastReapply = (): MethodCall => reapplies().at(-1) as MethodCall;
const reapplySettings = (c: MethodCall) =>
	(c.args as DbusValue[])[0] as unknown as Settings;

describe("binding to the admitted radio", () => {
	test("reads a radio at NetworkManager's unique name, bound by ifindex, name and permanent MAC", async () => {
		const r = await mustRead();
		expect(r.daemon).toBe(":1.7@812:4711");
		expect(r.device).toBe(DEV0);
		expect(r.apBssid).toBe(A);
		expect(r.lock).toBeNull();
		expect(r.ownership).toBe("free");
		expect(r.versionId).toBe(dev0.versionId);
		// Every call but the two bus lookups goes to the unique name.
		for (const c of nm.calls)
			expect(c.destination).toBe(
				c.member === "GetNameOwner" || c.member === "GetConnectionUnixProcessID"
					? "org.freedesktop.DBus"
					: ":1.7",
			);
		const applied = nm.calls.find((c) => c.member === "GetAppliedConnection");
		expect(applied?.args).toEqual([0]);
	});

	test("a different permanent MAC under the same name is not the admitted radio", async () => {
		dev0.permMac = "02:00:00:00:00:99";
		const r = await act.read(ID0);
		expect(r.ok ? "ok" : r.reason).toBe("identity-mismatch");
	});

	test("a radio replugged at any await of the read is refused", async () => {
		setup();
		await mustRead();
		const n = nm.calls.length;
		for (let k = 0; k < n; k++) {
			act.dispose();
			setup();
			let i = 0;
			nm.afterEach = () => {
				if (i++ === k) dev0.ifindex = 9;
			};
			const r = await act.read(ID0);
			expect(r.ok ? "ok" : r.reason).toMatch(
				/ifindex-changed|identity-mismatch|no-device/,
			);
		}
	});

	test("a NetworkManager restart at any await never yields a read that a request could use at the new daemon", async () => {
		await mustRead();
		const n = nm.calls.length;
		for (let k = 0; k <= n; k++) {
			act.dispose();
			setup();
			let i = 0;
			nm.afterEach = () => {
				if (i++ === k) nm.restart();
			};
			const r = await act.read(ID0);
			nm.afterEach = null;
			if (!r.ok) continue;
			const s = act.send(r.read, { kind: "lock" });
			if (!s.ok) continue;
			const reply = await s.pending.reply;
			if (!r.read.daemon.startsWith(`${nm.owner}@`)) {
				// Addressed to the old name: the bus refuses it, nothing lands.
				expect(reply.kind).toBe("refused");
				expect(appliedBssid(dev0.applied)).toBeNull();
			} else {
				expect(reply.kind).toBe("success");
			}
		}
	});

	test("an activation that changes during the read is refused (the sandwich)", async () => {
		nm.afterEach = (c) => {
			if (c.member === "GetAppliedConnection") nm.reactivate(DEV0);
		};
		const r = await act.read(ID0);
		expect(r.ok ? "ok" : r.reason).toBe("activation-changed");
	});

	test("a radio not activated is not read for a request", async () => {
		dev0.state = 70;
		const r = await act.read(ID0);
		expect(r.ok ? "ok" : r.reason).toBe("not-activated");
	});
});

describe("the one wire format", () => {
	test("a lock: the read's version id, both flags, the marker, the expectation and not-after", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "lock" });
		expect((await p.reply).kind).toBe("success");
		const c = lastReapply();
		expect(c.destination).toBe(":1.7");
		expect(c.signature).toBe("a{sa{sv}}tu");
		const [, versionId, flags] = c.args as [unknown, bigint, number];
		expect(versionId).toBe(r.versionId);
		expect(flags).toBe(0x40000001);
		expect(REAPPLY_FLAGS).toBe(0x40000001);
		const sent = reapplySettings(c);
		expect(appliedBssid(sent)).toBe(A);
		const data = appliedUserData(sent);
		expect(data.get("org.openstreambox.roaming")).toBe(`v1:${INSTANCE}:1`);
		expect(data.get("org.openstreambox.expect-bssid")).toBe(A);
		expect(data.get("org.openstreambox.not-after")).toBe(String(nm.now + 1000));
		// The daemon stripped its keys and kept the marker.
		expect(appliedBssid(dev0.applied)).toBe(A);
		expect([...appliedUserData(dev0.applied).keys()]).toEqual([
			"org.openstreambox.roaming",
		]);
	});

	test("a move expects the origin and names the target", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "move", target: B.toLowerCase() });
		expect((await p.reply).kind).toBe("success");
		const sent = reapplySettings(lastReapply());
		expect(appliedBssid(sent)).toBe(B);
		expect(appliedUserData(sent).get("org.openstreambox.expect-bssid")).toBe(A);
		expect(p.target).toBe(B);
		expect(dev0.busy).toBe(true);
	});

	test("a clear is flagged too, with the BSS the radio is on, and removes only the BSSID", async () => {
		await sendSettled(await mustRead(), { kind: "lock" });
		const r = await mustRead();
		expect(r.ownership).toBe("own");
		const p = mustSend(r, { kind: "clear", completed: true });
		expect((await p.reply).kind).toBe("success");
		const c = lastReapply();
		expect((c.args as [unknown, bigint, number])[2]).toBe(0x40000001);
		const sent = reapplySettings(c);
		expect(appliedBssid(sent)).toBeNull();
		expect(appliedUserData(sent).get("org.openstreambox.expect-bssid")).toBe(A);
		expect(appliedUserData(sent).get("org.openstreambox.roaming")).toBe(
			`v1:${INSTANCE}:2`,
		);
		expect(appliedBssid(dev0.applied)).toBeNull();
	});

	test("the marker's sequence advances on every request", async () => {
		await sendSettled(await mustRead(), { kind: "lock" });
		await sendSettled(await mustRead(), { kind: "clear", completed: true });
		await sendSettled(await mustRead(), { kind: "lock" });
		expect(
			reapplies().map((c) =>
				appliedUserData(reapplySettings(c)).get("org.openstreambox.roaming"),
			),
		).toEqual([`v1:${INSTANCE}:1`, `v1:${INSTANCE}:2`, `v1:${INSTANCE}:3`]);
	});

	test("never version id 0, never an empty connection", async () => {
		const r = await mustRead();
		expect(act.send({ ...r, versionId: 0n }, { kind: "lock" })).toEqual({
			ok: false,
			reason: "unbuildable",
		});
		expect(act.send({ ...r, applied: [] }, { kind: "lock" })).toEqual({
			ok: false,
			reason: "unbuildable",
		});
		expect(() =>
			buildReapplySettings([], {
				target: A,
				marker: `v1:${INSTANCE}:1`,
				expect: A,
				notAfterMs: 1,
			}),
		).toThrow();
		expect(reapplies()).toEqual([]);
	});

	test("never a request that leaves the BSSID as it is", async () => {
		await sendSettled(await mustRead(), { kind: "lock" });
		const r = await mustRead();
		expect(act.send(r, { kind: "lock" })).toEqual({
			ok: false,
			reason: "no-change",
		});
		expect(act.send(r, { kind: "move", target: A })).toEqual({
			ok: false,
			reason: "bad-target",
		});
		act.dispose();
		setup();
		expect(
			act.send(await mustRead(), { kind: "clear", completed: true }),
		).toEqual({
			ok: false,
			reason: "not-locked",
		});
	});

	test("no clear of a radio that is not COMPLETED, or that is on no BSS", async () => {
		await sendSettled(await mustRead(), { kind: "lock" });
		const r = await mustRead();
		expect(act.send(r, { kind: "clear", completed: false })).toEqual({
			ok: false,
			reason: "not-completed",
		});
		expect(
			act.send({ ...r, apBssid: null }, { kind: "clear", completed: true }),
		).toEqual({
			ok: false,
			reason: "no-access-point",
		});
	});

	test("an operator's lock is never changed; a foreign instance's lock only cleared (invariant 4)", async () => {
		// Support's pin: a BSSID without the marker.
		const pin = nm.externalReapply(
			DEV0,
			[
				...dev0.applied.filter(([n]) => n !== "802-11-wireless"),
				[
					"802-11-wireless",
					[
						...(dev0.applied.find(([n]) => n === "802-11-wireless")?.[1] ?? []),
						[
							"bssid",
							{ signature: "ay", value: new Uint8Array([10, 0, 0, 0, 0, 10]) },
						],
					],
				],
			] as Settings,
			dev0.versionId,
			0x1,
		);
		expect(pin.ok).toBe(true);
		const r = await mustRead();
		expect(r.ownership).toBe("operator");
		for (const req of [
			{ kind: "lock" },
			{ kind: "move", target: B },
			{ kind: "clear", completed: true },
		] as const)
			expect(act.send(r, req)).toEqual({ ok: false, reason: "operator-lock" });
		// A crashed backend's lock: another instance's marker.
		const foreign = { ...r, ownership: "foreign" as const };
		expect(act.send(foreign, { kind: "lock" })).toEqual({
			ok: false,
			reason: "foreign-lock",
		});
		expect(act.send(foreign, { kind: "move", target: B })).toEqual({
			ok: false,
			reason: "foreign-lock",
		});
		expect(reapplies()).toEqual([]);
	});

	test("a foreign instance's lock is cleared under this instance's marker", async () => {
		const other = otherActuator();
		const r0 = await other.read(ID0);
		if (!r0.ok) throw new Error("read");
		other.send(r0.read, { kind: "lock" });
		other.dispose();
		const r = await mustRead();
		expect(r.ownership).toBe("foreign");
		expect(r.marker?.instance).toBe(OTHER);
		const p = mustSend(r, { kind: "clear", completed: true });
		expect((await p.reply).kind).toBe("success");
		expect(appliedBssid(dev0.applied)).toBeNull();
	});

	test("user data other than the lock keys is kept", async () => {
		dev0.applied = [
			...dev0.applied,
			[
				"user",
				[["data", { signature: "a{ss}", value: [["org.example.note", "x"]] }]],
			],
		] as Settings;
		mustSend(await mustRead(), { kind: "lock" });
		const data = appliedUserData(reapplySettings(lastReapply()));
		expect(data.get("org.example.note")).toBe("x");
	});

	test("the caller's guard runs last; false sends nothing", async () => {
		const r = await mustRead();
		expect(act.send(r, { kind: "lock" }, () => false)).toEqual({
			ok: false,
			reason: "guarded",
		});
		expect(reapplies()).toEqual([]);
	});
});

describe("the expectation: the BSS the radio was read on", () => {
	test("a stayer that roamed after the choice is not read for a request", async () => {
		nm.selfRoam(DEV0, B);
		const r = await act.read(ID0, { expectAp: A });
		expect(r.ok ? "ok" : r.reason).toBe("expect-mismatch");
	});

	test("a stayer that roams between the read and the commit is refused, and not moved back", async () => {
		const r = await mustRead(ID0, { expectAp: A });
		nm.paused = true;
		const p = mustSend(r, { kind: "lock" });
		nm.selfRoam(DEV0, B);
		nm.pump();
		const reply = await p.reply;
		expect(reply).toMatchObject({
			kind: "refused",
			refusal: { class: "reread", reason: "expect-mismatch" },
		});
		expect(dev0.apBssid).toBe(B);
		expect(appliedBssid(dev0.applied)).toBeNull();
		expect(act.settle(p).state).toBe("refused");
	});

	test("a self-roam at any await of the read never lands a lock where the radio is not", async () => {
		await mustRead(ID0, { expectAp: A });
		const n = nm.calls.length;
		for (let k = 0; k < n; k++) {
			act.dispose();
			setup();
			let i = 0;
			nm.afterEach = () => {
				if (i++ === k) nm.selfRoam(DEV0, B);
			};
			const r = await act.read(ID0, { expectAp: A });
			nm.afterEach = null;
			if (r.ok) {
				const s = act.send(r.read, { kind: "lock" });
				if (s.ok) await s.pending.reply;
			}
			const lock = appliedBssid(dev0.applied);
			expect(lock === null || lock === dev0.apBssid).toBe(true);
		}
	});
});

describe("settlement", () => {
	test("a lock: a received success and its entry", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "lock" });
		await p.reply;
		const s = act.settle(p, { observation: await snapshot(r) });
		expect(s).toMatchObject({
			state: "outcome",
			outcome: { verdict: "done", detail: { outcome: "locked" } },
		});
		expect(act.unsettled(KEY0)).toBeNull();
	});

	test("a move stays pending while Busy, and settles on its entry", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "move", target: B });
		await p.reply;
		const busy = await snapshot(r);
		expect(busy.busy).toBe(true);
		expect(act.settle(p, { observation: busy })).toEqual({
			state: "pending",
			stuck: false,
		});
		expect(
			act.send(await mustRead(ID0), { kind: "clear", completed: true }),
		).toEqual({
			ok: false,
			reason: "queued",
			replaced: false,
		});
		nm.finishMove(DEV0, "moved");
		const s = act.settle(p, { observation: await snapshot(r) });
		expect(s).toMatchObject({
			state: "outcome",
			outcome: { verdict: "done", detail: { lock: B } },
		});
		expect(act.unsettled(KEY0)).toBeNull();
	});

	for (const [outcome, reason, verdict] of [
		["not-moved", undefined, "not-moved"],
		["failed", undefined, "target-failed"],
		["aborted", "deadline", "target-failed"],
		["aborted", "activation-ended", "reread"],
		["ap-on-phy", undefined, "reserved"],
	] as const)
		test(`a move that ends ${outcome}${reason ? `/${reason}` : ""} means ${verdict}`, async () => {
			const r = await mustRead();
			const p = mustSend(r, { kind: "move", target: B });
			await p.reply;
			nm.finishMove(DEV0, outcome, reason);
			expect(act.settle(p, { observation: await snapshot(r) })).toMatchObject({
				state: "outcome",
				outcome: { verdict },
			});
		});

	test("what each refusal asks of the caller", () => {
		const nmErr = (name: string, text: string) => new Error(`${name}: ${text}`);
		const ic = "org.freedesktop.NetworkManager.Device.IncompatibleConnection";
		const cases: [Error, string, string][] = [
			[
				nmErr(ic, "bssid-reapply: target-unknown: x"),
				"hold-target",
				"target-unknown",
			],
			[
				nmErr(ic, "bssid-reapply: target-incompatible: x"),
				"hold-target",
				"target-incompatible",
			],
			[nmErr(ic, "bssid-reapply: busy: x"), "retry", "busy"],
			[nmErr(ic, "bssid-reapply: ap-on-phy: x"), "reserved", "ap-on-phy"],
			[nmErr(ic, "bssid-reapply: expired: x"), "reread", "expired"],
			[nmErr(ic, "bssid-reapply: changed: x"), "reread", "changed"],
			[
				nmErr(ic, "bssid-reapply: expect-mismatch: x"),
				"reread",
				"expect-mismatch",
			],
			[
				nmErr(ic, "bssid-reapply: supplicant-unsupported: x"),
				"reread",
				"supplicant-unsupported",
			],
			[
				nmErr(ic, "bssid-reapply: eap-unsupported: x"),
				"reread",
				"eap-unsupported",
			],
			[nmErr(ic, "bssid-reapply: something-new: x"), "reread", "something-new"],
			[
				nmErr("org.freedesktop.NetworkManager.Device.VersionIdMismatch", "x"),
				"reread",
				"VersionIdMismatch",
			],
			[
				nmErr("org.freedesktop.NetworkManager.Device.NotActive", "x"),
				"reread",
				"NotActive",
			],
			[
				nmErr("org.freedesktop.NetworkManager.Settings.InvalidArgument", "x"),
				"bug",
				"InvalidArgument",
			],
			[
				nmErr("org.freedesktop.NetworkManager.Device.Failed", "x"),
				"bug",
				"Failed",
			],
			[
				nmErr("org.freedesktop.DBus.Error.ServiceUnknown", "x"),
				"nm-gone",
				"nm-gone",
			],
		];
		for (const [err, cls, reason] of cases)
			expect(classifyReplyError(err)).toEqual({
				kind: "refused",
				refusal: {
					class: cls as never,
					reason,
					error: expect.any(String) as never,
				},
			});
		for (const lost of [
			nmErr("org.freedesktop.DBus.Error.NoReply", "x"),
			new Error("bus connection ended"),
			new Error("Method call Reapply timed out after 25000ms"),
		])
			expect(classifyReplyError(lost).kind).toBe("lost");
	});

	test("a busy refusal settles at once and frees the radio for a later round", async () => {
		const r = await mustRead();
		mustSend(r, { kind: "move", target: B });
		// The other instance's view: a clear while the move runs.
		const other = otherActuator();
		const r2 = await other.read(ID0);
		if (!r2.ok) throw new Error("read");
		expect(r2.read.ownership).toBe("foreign");
		const p2 = other.send(r2.read, { kind: "clear", completed: true });
		if (!p2.ok) throw new Error(p2.reason);
		expect(await p2.pending.reply).toMatchObject({
			kind: "refused",
			refusal: { class: "retry", reason: "busy" },
		});
		expect(other.settle(p2.pending).state).toBe("refused");
		expect(other.unsettled(KEY0)).toBeNull();
		other.dispose();
	});

	test("an entry from the same base version is not consumed without a received success", async () => {
		const r = await mustRead();
		// Support's pin wins from the same version, while this request is on
		// the bus; the request is refused busy and its reply is lost.
		nm.paused = true;
		nm.loseReplyOf.add("Reapply");
		const p = mustSend(r, { kind: "lock" });
		const pinSettings = reapplySettings(lastReapply()).map(([n, props]) =>
			n === "user"
				? ([
						n,
						[
							[
								"data",
								{
									signature: "a{ss}",
									value: [
										["org.openstreambox.expect-bssid", A],
										["org.openstreambox.not-after", String(nm.now + 1000)],
									],
								},
							],
						],
					] as const)
				: n === "802-11-wireless"
					? ([
							n,
							[
								...props.filter(([k]) => k !== "bssid"),
								[
									"bssid",
									{
										signature: "ay",
										value: new Uint8Array([10, 0, 0, 0, 0, 11]),
									},
								],
							],
						] as const)
					: ([n, props] as const),
		) as Settings;
		expect(
			nm.externalReapply(DEV0, pinSettings, r.versionId, 0x40000001).ok,
		).toBe(true);
		nm.paused = false;
		nm.pump();
		expect((await p.reply).kind).toBe("lost");
		// The pin's move is still open: Busy, nothing settles.
		expect(act.settle(p, { observation: await snapshot(r) }).state).toBe(
			"pending",
		);
		nm.finishMove(DEV0, "moved");
		const snap = await snapshot(r);
		// The entry has this request's base version id and active connection…
		expect(
			snap.results.some(
				(e) =>
					e.baseVersionId === (p.correlation as R7Correlation).baseVersionId &&
					e.activeConnection === p.activation,
			),
		).toBe(true);
		// …and is the pin's: the ordered Busy-false read settles, nothing is consumed.
		expect(act.settle(p, { observation: snap })).toEqual({
			state: "unknown",
			why: "reply-lost",
		});
		expect(act.unsettled(KEY0)).toBeNull();
		// The re-read shows the truth: an operator's lock.
		expect((await mustRead()).ownership).toBe("operator");
	});

	test("a lost reply of a request that won is still not consumed; the radio is re-read", async () => {
		const r = await mustRead();
		nm.loseReplyOf.add("Reapply");
		const p = mustSend(r, { kind: "lock" });
		expect((await p.reply).kind).toBe("lost");
		expect(act.settle(p, { observation: await snapshot(r) })).toEqual({
			state: "unknown",
			why: "reply-lost",
		});
		const again = await mustRead();
		expect(again.ownership).toBe("own");
		expect(again.lock).toBe(A);
	});

	test("a snapshot sent before the request proves nothing", async () => {
		const r = await mustRead();
		nm.paused = true;
		const early = act.observe(r);
		const p = mustSend(r, { kind: "move", target: B });
		nm.deliver(1);
		const snap = await early;
		expect(snap?.busy).toBe(false);
		expect(act.settle(p, snap ? { observation: snap } : {}).state).toBe(
			"pending",
		);
		nm.paused = false;
		nm.pump();
		await p.reply;
	});

	test("a success whose entry is gone settles on ordered Busy false, with nothing consumed", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "lock" });
		await p.reply;
		dev0.results = [];
		expect(act.settle(p, { observation: await snapshot(r) })).toEqual({
			state: "unknown",
			why: "outcome-missing",
		});
	});

	test("after a reconnect the order is gone: Busy false proves nothing until 1 s past not-after", async () => {
		const r = await mustRead();
		nm.paused = true;
		const p = mustSend(r, { kind: "lock" });
		nm.transport.bounce();
		nm.paused = false;
		expect((await p.reply).kind).toBe("lost");
		const early = await snapshot(r);
		expect(early.busy).toBe(false);
		expect(act.settle(p, { observation: early }).state).toBe("pending");
		nm.now = p.notAfterMs + FENCE_MARGIN_MS;
		expect(act.settle(p, { observation: await snapshot(r) })).toEqual({
			state: "unknown",
			why: "reply-lost",
		});
	});

	test("a NetworkManager restart ends a pending request; a call to the old name is refused at the bus", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "move", target: B });
		await p.reply;
		nm.restart();
		expect(act.settle(p).state).toBe("pending");
		await backend.bindOwner();
		expect(act.settle(p)).toEqual({ state: "ended", why: "nm-restarted" });
		// A read from before the restart cannot be sent.
		expect(act.send(r, { kind: "lock" })).toEqual({
			ok: false,
			reason: "daemon-changed",
		});
	});

	test("a restarted bus that hands the same name to a new daemon is a new daemon", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "move", target: B });
		await p.reply;
		nm.busRestart();
		expect(nm.owner).toBe(":1.7");
		await backend.bindOwner();
		expect(backend.daemon()).not.toBe(r.daemon);
		expect(act.settle(p)).toEqual({ state: "ended", why: "nm-restarted" });
		expect(act.send(r, { kind: "lock" })).toEqual({
			ok: false,
			reason: "daemon-changed",
		});
	});

	test("a new activation ends a pending request", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "move", target: B });
		await p.reply;
		nm.reactivate(DEV0);
		const r2 = await act.read(ID0);
		if (!r2.ok) throw new Error(r2.reason);
		expect(act.settle(p, { activation: r2.read.activation })).toEqual({
			state: "ended",
			why: "activation-changed",
		});
	});

	test("unsettled after 14 s: stuck, and still pending", async () => {
		const r = await mustRead();
		const p = mustSend(r, { kind: "move", target: B });
		await p.reply;
		nm.now += SETTLE_BOUND_MS;
		expect(act.settle(p, { observation: await snapshot(r) })).toEqual({
			state: "pending",
			stuck: false,
		});
		nm.now += 1;
		expect(act.settle(p, { observation: await snapshot(r) })).toEqual({
			state: "pending",
			stuck: true,
		});
		expect(act.unsettled(KEY0)).toBe(p);
	});

	test("one radio's unsettled request does not hold the other radio", async () => {
		const p = mustSend(await mustRead(ID0), { kind: "move", target: B });
		await p.reply;
		const q = mustSend(await mustRead(ID1), { kind: "lock" });
		expect((await q.reply).kind).toBe("success");
		expect(dev1.busy).toBe(false);
	});
});

describe("not-after on every request, clears included", () => {
	test("a dead instance's flagged clear of a COMPLETED stayer arriving 3 s late is refused expired", async () => {
		await sendSettled(await mustRead(), { kind: "lock" });
		const r = await mustRead();
		nm.paused = true;
		const p = mustSend(r, { kind: "clear", completed: true });
		const wire = lastReapply();
		// The backend dies: the message never reached the daemon in time.
		nm.transport.bounce();
		nm.paused = false;
		await p.reply;
		nm.now += 3_000;
		const [settings, versionId, flags] = wire.args as [
			Settings,
			bigint,
			number,
		];
		const late = nm.externalReapply(DEV0, settings, versionId, flags);
		expect(late.ok).toBe(false);
		if (!late.ok)
			expect(late.error.message).toContain("bssid-reapply: expired:");
		expect(appliedBssid(dev0.applied)).toBe(A);
	});

	test("a move the daemon receives past its not-after changes nothing", async () => {
		const r = await mustRead();
		nm.paused = true;
		const p = mustSend(r, { kind: "move", target: B });
		nm.now += 1_001;
		nm.paused = false;
		nm.pump();
		expect(await p.reply).toMatchObject({
			kind: "refused",
			refusal: { reason: "expired" },
		});
		expect(appliedBssid(dev0.applied)).toBeNull();
		expect(dev0.busy).toBe(false);
	});
});

describe("the Version probe, and stock NetworkManager", () => {
	test("Version 1 is patched, 0 an unpatched supplicant, an error stock", async () => {
		const r = await mustRead();
		expect(await act.probe(r)).toBe("patched");
		nm.version = 0;
		expect(await act.probe(r)).toBe("supplicant-unpatched");
		nm.version = null;
		expect(await act.probe(r)).toBe("unsupported");
		expect(await act.observe(r)).toBeNull();
	});

	test("an unpatched supplicant refuses every request, a clear included", async () => {
		nm.version = 0;
		const p = mustSend(await mustRead(), { kind: "lock" });
		expect(await p.reply).toMatchObject({
			kind: "refused",
			refusal: { reason: "supplicant-unsupported" },
		});
	});

	test("stock NetworkManager refuses the flag; nothing changes", async () => {
		nm.version = null;
		const p = mustSend(await mustRead(), { kind: "lock" });
		expect(await p.reply).toMatchObject({
			kind: "refused",
			refusal: { class: "bug" },
		});
		expect(appliedBssid(dev0.applied)).toBeNull();
	});
});

describe("scans and access points", () => {
	test("RequestScan names the SSID, at most once per 8 s per radio", async () => {
		const r = await mustRead();
		const ssid = new TextEncoder().encode("venue");
		expect(await act.requestScan(r, ssid)).toBe("requested");
		expect(await act.requestScan(r, ssid)).toBe("spacing");
		nm.now += 8_000;
		expect(await act.requestScan(r, ssid)).toBe("requested");
		expect(dev0.scans).toEqual([[ssid], [ssid]]);
	});

	test("the access points of the radio's device, with LastSeen in boottime seconds", async () => {
		const r = await mustRead();
		const aps = await act.accessPoints(r);
		expect(aps?.map((a) => a.bssid)).toEqual([A, B, C]);
		expect(aps?.[0]?.lastSeen).toBe(Math.floor(nm.now / 1000));
		expect(aps?.[0]?.strength).toBe(70);
	});
});
