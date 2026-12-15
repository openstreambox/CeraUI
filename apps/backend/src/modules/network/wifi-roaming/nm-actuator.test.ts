import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { variant } from "@ceralive/modem-control/transport";

import {
	busError,
	type ModelAp,
	NmV1Model,
	settingBssid,
	userData,
	withBssid,
	withUserData,
} from "../../../tests/helpers/nm-v1-model.ts";
import {
	type Applied,
	afterFence,
	COUNTER_CONNECTION_ID,
	classify,
	decidedOn,
	MARKER_KEY,
	PROBE_VERSION_ID,
	parseOwned,
	type Sample,
} from "./actuator-rules.ts";
import {
	createNmActuator,
	installedNmVersion,
	type NmActuator,
	type OwnedStore,
	ownedFileStore,
	REATTACH_SPACING_MS,
	randomNonce,
	type SendGuard,
	type Station,
} from "./nm-actuator.ts";

const O = "AA:00:00:00:00:01";
const X = "AA:00:00:00:00:02";
const Y = "AA:00:00:00:00:03";
const INSTANCE = "c0ffee01";
const RADIO = { ifname: "wlan0", ifindex: 3, permMac: "02:11:22:33:44:55" };

interface MemStore extends OwnedStore {
	text: string | null;
}

function memStore(text: string | null = null): MemStore {
	const store: MemStore = {
		text,
		read: async () => store.text,
		write: async (t) => {
			store.text = t;
		},
	};
	return store;
}

let models: NmV1Model[] = [];

afterEach(() => {
	// No test may make the actuator send anything the interface forbids.
	for (const nm of models) expect(nm.violations).toEqual([]);
	models = [];
});

function actuatorFor(nm: NmV1Model, store: OwnedStore, instance = INSTANCE) {
	let n = 0;
	return createNmActuator({
		transport: nm.transport,
		instance,
		run: nm.iw,
		now: () => nm.now,
		boottimeMs: () => nm.now,
		readIfindex: (i) => nm.sysfsIfindex(i),
		readProcessStart: (pid) => nm.processStarts.get(pid) ?? null,
		readBootId: () => nm.bootId,
		readProcessExe: (pid) => nm.exe(pid),
		readInstalledVersion: async () => nm.packageVersion,
		owned: store,
		nonce: () => {
			n += 1;
			return n.toString(16).padStart(32, "0");
		},
	});
}

function setup(opts: { counter?: boolean } = {}) {
	const nm = new NmV1Model();
	models.push(nm);
	const counter = opts.counter === false ? null : nm.addCounter();
	const radio = nm.addWifi({
		iface: RADIO.ifname,
		permMac: RADIO.permMac,
		ifindex: RADIO.ifindex,
		aps: [O, X, Y],
		at: O,
	});
	const store = memStore();
	const act = actuatorFor(nm, store);
	return { nm, counter, radio, store, act };
}

/** Lets every request through. */
const FREE: SendGuard = { tick: () => true, send: () => true };

async function bound(act: NmActuator): Promise<Station> {
	const r = await act.bind(RADIO);
	if (!r.ok) throw new Error(`bind: ${r.reason}`);
	return r.value;
}

async function sampled(act: NmActuator, s: Station): Promise<Sample> {
	const r = await act.sample(s);
	if (!r.ok) throw new Error(`sample: ${r.reason}`);
	return r.value;
}

async function appliedNow(act: NmActuator, s: Station): Promise<Applied> {
	const r = await act.applied(s);
	if (!r.ok) throw new Error(`applied: ${r.reason}`);
	return r.value;
}

/** A lock on the current BSS, proven and recorded. */
async function lockHere(act: NmActuator, s: Station) {
	const sent = await act.write(
		s,
		{ kind: "lock" },
		await sampled(act, s),
		FREE,
	);
	if (!sent.ok) throw new Error(`lock: ${sent.reason}`);
	expect(await sent.write.reply).toEqual({ kind: "success" });
	const a = await appliedNow(act, s);
	expect(act.commit(sent.write, a)).toBe("ours");
	expect(await act.prove(sent.write, a)).toBe("proven");
	await act.record(s, { activeConnection: a.activeConnection, versionId: a.v });
	return { w: sent.write, a };
}

const radioReapplies = (nm: NmV1Model, path: string) =>
	nm.reapplies.filter((r) => r.device === path);

const addNote = (s: Parameters<typeof withUserData>[0]) =>
	withUserData(s, new Map([...userData(s), ["note", "edited"]]));

describe("binding", () => {
	test("binds one activation by name, ifindex and permanent MAC", async () => {
		const { act, radio, nm } = setup();
		const s = await bound(act);
		expect(s).toMatchObject({
			device: radio.path,
			activeConnection: radio.active,
			client: nm.clientOwner,
			clientInterface: radio.client,
			network: nm.networkOf(radio),
			nm: { name: nm.owner, bootId: nm.bootId },
		});
	});

	test("refuses a different radio, a moved ifindex, no client or no activation", async () => {
		const { act, nm, radio } = setup();
		expect(
			await act.bind({ ...RADIO, permMac: "02:00:00:00:00:09" }),
		).toMatchObject({
			ok: false,
			reason: "identity-mismatch",
		});
		expect(await act.bind({ ...RADIO, ifindex: 4 })).toMatchObject({
			ok: false,
			reason: "ifindex-changed",
		});
		nm.clientOwner = null;
		expect(await act.bind(RADIO)).toMatchObject({
			ok: false,
			reason: "client-absent",
		});
		nm.clientOwner = ":1.9";
		radio.state = 50;
		expect(await act.bind(RADIO)).toMatchObject({
			ok: false,
			reason: "not-activated",
		});
	});

	test("a new activation, a NetworkManager restart or a moved ifindex ends the binding", async () => {
		const { act, nm, radio } = setup();
		let s = await bound(act);
		nm.reactivate(radio, O);
		expect(await act.sample(s)).toMatchObject({
			ok: false,
			reason: "teardown",
		});
		s = await bound(act);
		nm.restartNm();
		expect(await act.sample(s)).toMatchObject({
			ok: false,
			reason: "teardown",
		});
		s = await bound(act);
		radio.ifindex = 7;
		expect(await act.sample(s)).toMatchObject({
			ok: false,
			reason: "teardown",
		});
	});

	test("the Wi-Fi client restarting under a kept activation ends the binding", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		nm.restartClientKeepingActivation(radio);
		expect(await act.sample(s)).toMatchObject({
			ok: false,
			reason: "teardown",
		});
	});
});

describe("reassociation", () => {
	test("asks the bound radio's Wi-Fi client, at most once in its spacing", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		expect(await act.reattach(s)).toBe("requested");
		expect(await act.reattach(s)).toBe("spacing");
		nm.now += REATTACH_SPACING_MS;
		expect(await act.reattach(s)).toBe("requested");
		expect(nm.reattaches).toEqual([s.clientInterface, s.clientInterface]);
		expect(nm.reapplies).toEqual([]);
	});

	test("a binding that ended, or a client that is gone, is refused", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		nm.restartClientKeepingActivation(radio);
		expect(await act.reattach(s)).toBe("refused");
		nm.now += REATTACH_SPACING_MS;
		const t = await bound(act);
		nm.clientOwner = ":1.77";
		expect(await act.reattach(t)).toBe("refused");
		expect(nm.reattaches).toEqual([]);
	});
});

describe("settled samples", () => {
	test("an unlocked radio on O is settled(O, unset)", async () => {
		const { act } = setup();
		const s = await bound(act);
		expect(classify(await sampled(act, s))).toMatchObject({
			phase: "settled",
			bracketed: true,
			mismatch: false,
			position: { bssid: O },
			lock: null,
		});
	});

	test("a roam between the two kernel reads is not settled", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		let reads = 0;
		nm.afterIw = () => {
			reads += 1;
			if (reads === 2) nm.selfRoam(radio, Y);
		};
		expect(classify(await sampled(act, s)).phase).toBe("unsettled");
	});

	test("an association attempt and a link loss", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		nm.startAttempt(radio, X);
		expect(classify(await sampled(act, s)).phase).toBe("attempt");
		nm.finishAttempt(radio);
		expect(classify(await sampled(act, s))).toMatchObject({
			phase: "settled",
			position: { bssid: X },
		});
		nm.linkLoss(radio);
		expect(classify(await sampled(act, s)).phase).toBe("link-loss");
	});

	test("the client reads are property reads only", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		await sampled(act, s);
		expect(await act.client(s)).toEqual({
			ok: true,
			value: { state: "completed", readback: null, scanning: false },
		});
		const clientCalls = nm.calls.filter(
			(c) => c.destination === nm.clientOwner,
		);
		expect(clientCalls.length).toBeGreaterThan(0);
		for (const c of clientCalls) expect(c.member).toBe("Get");
	});
});

describe("writes", () => {
	test("a lock ticks the counter, then writes the BSSID and its marker on the read version", async () => {
		const { act, nm, radio, counter } = setup();
		const s = await bound(act);
		const before = radio.v;
		const { w, a } = await lockHere(act, s);
		const ticks = radioReapplies(nm, (counter as { path: string }).path);
		expect(ticks).toHaveLength(1);
		expect(userData(ticks[0]?.settings ?? []).get(MARKER_KEY)).toBe(
			`v1:${INSTANCE}:1:none`,
		);
		expect(w.p).toBe(counter?.v as bigint);
		const writes = radioReapplies(nm, radio.path);
		expect(writes).toHaveLength(1);
		expect(writes[0]?.versionId).toBe(before);
		expect(settingBssid(writes[0]?.settings ?? [])).toBe(O);
		expect(a).toMatchObject({ bssid: O, v: w.p + 1n });
		expect(a.markerText).toBe(`v1:${INSTANCE}:1:${O}`);
		expect(classify(await sampled(act, s))).toMatchObject({
			phase: "settled",
			lock: O,
		});
		expect(await act.confirm(s, w, a.v)).toEqual({
			ok: true,
			value: { result: "took", mismatch: false },
		});
	});

	test("a proven lock is recorded for this NetworkManager instance", async () => {
		const { act, store, nm } = setup();
		const s = await bound(act);
		const { a } = await lockHere(act, s);
		expect(act.owned(s)).toEqual({
			activeConnection: a.activeConnection,
			versionId: a.v,
		});
		const f = parseOwned(store.text);
		expect(f?.nm).toEqual({
			name: nm.owner as string,
			process: "812:4711",
			bootId: nm.bootId,
		});
		await act.forget(s);
		expect(act.owned(s)).toBeNull();
		expect(parseOwned(store.text)?.devices).toEqual({});
	});

	test("an owned lock moves to X and the client follows", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		await lockHere(act, s);
		const sent = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			await sampled(act, s),
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		expect(await sent.write.reply).toEqual({ kind: "success" });
		nm.runRoams();
		const a = await appliedNow(act, s);
		expect(act.commit(sent.write, a)).toBe("ours");
		expect(await act.prove(sent.write, a)).toBe("proven");
		expect(await act.confirm(s, sent.write, a.v)).toEqual({
			ok: true,
			value: { result: "took", mismatch: false },
		});
		expect(classify(await sampled(act, s))).toMatchObject({
			phase: "settled",
			position: { bssid: X },
			lock: X,
		});
	});

	test("a move from an unlocked radio needs no ownership", async () => {
		const { act } = setup();
		const s = await bound(act);
		const sent = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			await sampled(act, s),
			FREE,
		);
		expect(sent.ok).toBe(true);
	});

	test("a lock the client refused to take reads back as rejected", async () => {
		const { act, nm, radio } = setup();
		nm.clientOf(radio).rejectSet = true;
		const s = await bound(act);
		const sent = await act.write(
			s,
			{ kind: "lock" },
			await sampled(act, s),
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		await sent.write.reply;
		const a = await appliedNow(act, s);
		expect(await act.prove(sent.write, a)).toBe("proven");
		expect(await act.confirm(s, sent.write, a.v)).toEqual({
			ok: true,
			value: { result: "rejected", mismatch: true },
		});
		expect(classify(await sampled(act, s)).mismatch).toBe(true);
	});

	test("an operator's pin right after a clear is a takeover", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		await lockHere(act, s);
		const read = await sampled(act, s);
		const sent = await act.write(
			s,
			{ kind: "clear", on: decidedOn(read) },
			read,
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		await sent.write.reply;
		const a = await appliedNow(act, s);
		expect(a.bssid).toBeNull();
		expect(await act.prove(sent.write, a)).toBe("proven");
		expect(nm.operatorReapply(radio, (x) => withBssid(x, Y))).toBe("ok");
		expect(await act.confirm(s, sent.write, a.v)).toEqual({
			ok: true,
			value: { result: "taken-over", mismatch: false },
		});
	});

	test("a takeover seen at A1 stands when the client cannot be read", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const { w, a } = await lockHere(act, s);
		expect(nm.operatorReapply(radio, (x) => withBssid(x, Y))).toBe("ok");
		nm.clientOwner = null;
		expect(await act.confirm(s, w, a.v)).toEqual({
			ok: true,
			value: { result: "taken-over", mismatch: null },
		});
	});

	test("a takeover whose applied BSSID the client does not hold is also a mismatch", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const { w, a } = await lockHere(act, s);
		expect(nm.operatorReapply(radio, (x) => withBssid(x, Y))).toBe("ok");
		nm.clientDirect(radio, X);
		expect(await act.confirm(s, w, a.v)).toEqual({
			ok: true,
			value: { result: "taken-over", mismatch: true },
		});
	});

	test("a lost reply still proves by the marker and V = P + 1", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		nm.loseReply = (c) => c.member === "Reapply" && c.path === radio.path;
		const sent = await act.write(
			s,
			{ kind: "lock" },
			await sampled(act, s),
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		expect((await sent.write.reply).kind).toBe("lost");
		const a = await appliedNow(act, s);
		expect(act.commit(sent.write, a)).toBe("ours");
		expect(await act.prove(sent.write, a)).toBe("proven");
	});
});

describe("write provenance", () => {
	async function lockWithWindow(
		during: (nm: NmV1Model) => void,
		after?: (nm: NmV1Model) => void,
	) {
		const env = setup();
		const { act, nm, radio, counter } = env;
		const s = await bound(act);
		nm.afterEach = (c) => {
			if (c.member === "Reapply" && c.path === counter?.path) during(nm);
			if (c.member === "Reapply" && c.path === radio.path) {
				nm.afterEach = null;
				after?.(nm);
			}
		};
		const sent = await act.write(
			s,
			{ kind: "lock" },
			await sampled(act, s),
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		await sent.write.reply;
		const a = await appliedNow(act, s);
		expect(act.commit(sent.write, a)).toBe("ours");
		return { ...env, s, w: sent.write, a };
	}

	test("an id taken in the window by a connection that stays active is witnessed", async () => {
		const { act, w, a } = await lockWithWindow((nm) => nm.activateModem());
		expect(a.v).toBe(w.p + 2n);
		expect(await act.prove(w, a)).toBe("proven");
	});

	test("an id taken in the window by a failed activation leaves the write ambiguous", async () => {
		const { act, w, a } = await lockWithWindow((nm) => nm.failedActivation());
		expect(a.v).toBe(w.p + 2n);
		expect(await act.prove(w, a)).toBe("ambiguous");
	});

	test("a connection that took an id in the window and re-registered after leaves it ambiguous", async () => {
		let modem: ReturnType<NmV1Model["activateModem"]> | null = null;
		const { act, w, a } = await lockWithWindow(
			(nm) => {
				modem = nm.activateModem();
			},
			(nm) => {
				if (modem) nm.reactivate(modem, O);
			},
		);
		expect(a.v).toBe(w.p + 2n);
		expect(await act.prove(w, a)).toBe("ambiguous");
	});

	test("another writer moving away and back with the marker kept is ambiguous", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const sent = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			await sampled(act, s),
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		await sent.write.reply;
		nm.runRoams();
		expect(nm.operatorReapply(radio, (x) => withBssid(x, Y))).toBe("ok");
		nm.runRoams();
		expect(nm.operatorReapply(radio, (x) => withBssid(x, X))).toBe("ok");
		nm.runRoams();
		const a = await appliedNow(act, s);
		expect(act.commit(sent.write, a)).toBe("ours");
		expect(await act.prove(sent.write, a)).toBe("ambiguous");
	});

	test("a BSSID change that keeps the user data is another writer's", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const { w } = await lockHere(act, s);
		expect(nm.operatorReapply(radio, (x) => withBssid(x, Y))).toBe("ok");
		const a = await appliedNow(act, s);
		expect(a.markerText).toBe(`v1:${INSTANCE}:1:${O}`);
		expect(act.commit(w, a)).toBe("other");
	});
});

describe("read before write", () => {
	test("a radio that left the origin sends nothing", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		nm.selfRoam(radio, Y);
		const sent = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			await sampled(act, s),
			FREE,
		);
		expect(sent).toEqual({ ok: false, reason: "origin-moved" });
		expect(nm.reapplies).toEqual([]);
	});

	test("another writer between the read and the write: refused, nothing changed, the barrier ends", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const admission = await sampled(act, s);
		let v = 0n;
		const sent = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			admission,
			{
				...FREE,
				// Right with the send, so no look can show it.
				send: () => {
					expect(nm.operatorReapply(radio, addNote)).toBe("ok");
					v = radio.v;
					return true;
				},
			},
		);
		if (!sent.ok) throw new Error(sent.reason);
		expect(await sent.write.reply).toMatchObject({
			kind: "refused",
			reason: "version-mismatch",
		});
		expect(radio.v).toBe(v);
		expect(settingBssid(radio.applied ?? [])).toBeNull();
		const again = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			await sampled(act, s),
			FREE,
		);
		expect(again.ok).toBe(true);
	});

	test("a lock someone else set is not this instance's to move or clear", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		expect(nm.operatorReapply(radio, (x) => withBssid(x, O))).toBe("ok");
		const adm = await sampled(act, s);
		expect(
			await act.write(s, { kind: "move", target: X, origin: O }, adm, FREE),
		).toEqual({
			ok: false,
			reason: "not-owned",
		});
		expect(
			await act.write(s, { kind: "clear", on: decidedOn(adm) }, adm, FREE),
		).toEqual({
			ok: false,
			reason: "not-owned",
		});
		expect(radioReapplies(nm, radio.path)).toHaveLength(1);
	});

	test("an applied lock the restarted client no longer holds is mismatched, not moved", async () => {
		const { act, nm, radio } = setup();
		expect(nm.operatorReapply(radio, (x) => withBssid(x, Y))).toBe("ok");
		nm.runRoams();
		nm.restartClientKeepingActivation(radio);
		const s = await bound(act);
		const adm = await sampled(act, s);
		expect(classify(adm)).toMatchObject({ mismatch: true, phase: "unsettled" });
		expect(
			await act.write(s, { kind: "move", target: X, origin: Y }, adm, FREE),
		).toEqual({
			ok: false,
			reason: "mismatched",
		});
	});

	test("what changed during the tick stops the write, however well it fits", async () => {
		const changes: [string, (x: ReturnType<typeof setup>) => void][] = [
			["a new version", ({ nm, radio }) => nm.operatorReapply(radio, addNote)],
			[
				"a new association with the same AP",
				({ nm, radio }) => {
					nm.now += 5;
					nm.selfRoam(radio, O);
				},
			],
		];
		for (const [what, change] of changes) {
			const x = setup();
			const { act, nm, radio, counter } = x;
			const s = await bound(act);
			const admission = await sampled(act, s);
			nm.afterEach = (c) => {
				if (c.member !== "Reapply" || c.path !== counter?.path) return;
				nm.afterEach = null;
				change(x);
			};
			const sent = await act.write(
				s,
				{ kind: "move", target: X, origin: O },
				admission,
				FREE,
			);
			expect([what, sent]).toEqual([
				what,
				{ ok: false, reason: "station-changed", lookMs: 0 },
			]);
			expect(settingBssid(radio.applied ?? [])).toBeNull();
		}
	});

	test("a failed re-check at the send step writes nothing", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const sent = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			await sampled(act, s),
			{ ...FREE, send: () => false },
		);
		expect(sent).toEqual({
			ok: false,
			reason: "prechecked-out",
			lookMs: 0,
		});
		expect(radioReapplies(nm, radio.path)).toEqual([]);
	});

	test("one write at a time until its outcome is read", async () => {
		const { act } = setup();
		const s = await bound(act);
		const first = await act.write(
			s,
			{ kind: "lock" },
			await sampled(act, s),
			FREE,
		);
		if (!first.ok) throw new Error(first.reason);
		await first.write.reply;
		const adm = await sampled(act, s);
		expect(
			await act.write(s, { kind: "move", target: X, origin: O }, adm, FREE),
		).toEqual({
			ok: false,
			reason: "barrier",
		});
		expect(act.commit(first.write, adm.a2)).toBe("ours");
		const next = await act.write(
			s,
			{ kind: "move", target: X, origin: O },
			await sampled(act, s),
			FREE,
		);
		// The lock is not recorded yet, so the move is refused by ownership,
		// not by the barrier.
		expect(next).toEqual({ ok: false, reason: "not-owned" });
	});
});

describe("qualification and the counter", () => {
	test("the fork's package, running, with the counter active qualifies", async () => {
		const { act } = setup();
		expect(await act.qualification()).toEqual({
			version: "1.52.1-1+ceralive.1",
			daemon: "1.52.1",
			qualified: true,
			counter: true,
		});
	});

	test("a stock package does not qualify", async () => {
		const { act, nm } = setup();
		nm.packageVersion = "1.52.1-1";
		expect((await act.qualification()).qualified).toBe(false);
		nm.packageVersion = null;
		expect((await act.qualification()).qualified).toBe(false);
	});

	test("a daemon still running the binary the fork package replaced does not qualify", async () => {
		const { act, nm } = setup();
		nm.exeReplaced = true;
		expect((await act.qualification()).qualified).toBe(false);
	});

	test("a daemon of another upstream version than the package does not qualify", async () => {
		const { act, nm } = setup();
		nm.version = "1.50.0";
		expect((await act.qualification()).qualified).toBe(false);
	});

	test("without the counter connection nothing is written to the radio", async () => {
		const { act, nm } = setup({ counter: false });
		expect((await act.qualification()).counter).toBe(false);
		const s = await bound(act);
		expect(
			await act.write(s, { kind: "lock" }, await sampled(act, s), FREE),
		).toEqual({
			ok: false,
			reason: "no-counter",
		});
		expect(nm.reapplies).toEqual([]);
	});

	test("another tick on the counter in between is a conflict and nothing is written to the radio", async () => {
		const { act, nm, radio, counter } = setup();
		const s = await bound(act);
		const adm = await sampled(act, s);
		nm.afterEach = (c) => {
			if (c.member === "GetAppliedConnection" && c.path === counter?.path) {
				nm.afterEach = null;
				nm.operatorReapply(counter, addNote);
			}
		};
		expect(await act.write(s, { kind: "lock" }, adm, FREE)).toEqual({
			ok: false,
			reason: "tick-conflict",
		});
		expect(radioReapplies(nm, radio.path)).toEqual([]);
	});

	test("a counter reactivated after the tick proves nothing and nothing is written to the radio", async () => {
		const { act, nm, radio, counter } = setup();
		const s = await bound(act);
		const adm = await sampled(act, s);
		nm.afterEach = (c) => {
			if (c.member === "Reapply" && c.path === counter?.path) {
				nm.afterEach = null;
				nm.reactivate(counter, "");
			}
		};
		expect(await act.write(s, { kind: "lock" }, adm, FREE)).toEqual({
			ok: false,
			reason: "no-counter",
		});
		expect(radioReapplies(nm, radio.path)).toEqual([]);
	});

	test("another tick landing after this one's is a conflict and nothing is written to the radio", async () => {
		const { act, nm, radio, counter } = setup();
		const s = await bound(act);
		const adm = await sampled(act, s);
		nm.afterEach = (c) => {
			if (c.member === "Reapply" && c.path === counter?.path) {
				nm.afterEach = null;
				nm.operatorReapply(counter, (x) =>
					withUserData(
						x,
						new Map([...userData(x), [MARKER_KEY, `v1:${INSTANCE}:9:none`]]),
					),
				);
			}
		};
		expect(await act.write(s, { kind: "lock" }, adm, FREE)).toEqual({
			ok: false,
			reason: "tick-conflict",
		});
		expect(radioReapplies(nm, radio.path)).toEqual([]);
	});

	test("the counter is found by its connection id", () => {
		expect(COUNTER_CONNECTION_ID).toBe("ceralive-roaming-counter");
	});
});

describe("the wrong-version probe", () => {
	test("tells the fork from stock, locked or not, and changes nothing", async () => {
		for (const patched of [true, false])
			for (const locked of [false, true]) {
				const { act, nm, radio } = setup();
				if (locked)
					expect(nm.operatorReapply(radio, (x) => withBssid(x, O))).toBe("ok");
				nm.patched = patched;
				const v = radio.v;
				const s = await bound(act);
				expect(await act.probe(s)).toBe(patched ? "patched" : "stock");
				const sent = radioReapplies(nm, radio.path).at(-1);
				expect(sent?.versionId).toBe(PROBE_VERSION_ID);
				expect(settingBssid(sent?.settings ?? [])).toBe(locked ? null : O);
				expect(radio.v).toBe(v);
			}
	});

	test("an activation that is not up is not probed", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		radio.state = 50;
		expect(await act.probe(s)).toBe("unknown");
		expect(nm.reapplies).toEqual([]);
	});
});

describe("fences", () => {
	test("a timeout fence that may not go does not even tick", async () => {
		const { act, nm, radio, counter } = setup();
		const s = await bound(act);
		const { a } = await lockHere(act, s);
		const count = (path: string) => radioReapplies(nm, path).length;
		const before = [count(radio.path), count(counter?.path as string)];
		expect(await act.fence(s, "timeout", a, () => false)).toEqual({
			ok: false,
			reason: "prechecked-out",
		});
		expect([count(radio.path), count(counter?.path as string)]).toEqual(before);
	});

	test("a fence changes only its nonce", async () => {
		const { act } = setup();
		const s = await bound(act);
		const { a: locked } = await lockHere(act, s);
		const f = await act.fence(s, "timeout", locked, () => true);
		if (!f.ok) throw new Error(f.reason);
		expect(await f.fence.reply).toEqual({ kind: "success" });
		const a = await appliedNow(act, s);
		expect(a).toMatchObject({
			bssid: locked.bssid,
			markerText: locked.markerText,
			fence: f.fence.attempt.nonce,
		});
		expect(afterFence(null, [f.fence.attempt], a, await act.held())).toBe(
			"fence-proven",
		);
	});

	test("each timeout retry takes its own nonce and its own tick", async () => {
		const { act, nm, radio, counter } = setup();
		const s = await bound(act);
		const { a: locked } = await lockHere(act, s);
		const ticksBefore = radioReapplies(nm, counter?.path as string).length;
		nm.dropCall = (c) => c.member === "Reapply" && c.path === radio.path;
		const f1 = await act.fence(s, "timeout", locked, () => true);
		if (!f1.ok) throw new Error(f1.reason);
		expect((await f1.fence.reply).kind).toBe("lost");
		// An activation fails between the two attempts and takes an id.
		nm.failedActivation();
		const f2 = await act.fence(s, "timeout", locked, () => true);
		if (!f2.ok) throw new Error(f2.reason);
		expect(await f2.fence.reply).toEqual({ kind: "success" });
		expect(
			radioReapplies(nm, counter?.path as string).length - ticksBefore,
		).toBe(2);
		expect(f2.fence.attempt.nonce).not.toBe(f1.fence.attempt.nonce);
		expect(f2.fence.attempt.p).toBe((f1.fence.attempt.p as bigint) + 2n);
		const a = await appliedNow(act, s);
		expect(a.fence).toBe(f2.fence.attempt.nonce);
		expect(
			afterFence(
				null,
				[f1.fence.attempt, f2.fence.attempt],
				a,
				await act.held(),
			),
		).toBe("fence-proven");
	});

	test("a reapply that copies an earlier fence's nonce after the retry's tick proves nothing", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const { a: locked } = await lockHere(act, s);
		nm.loseReply = (c) => c.member === "Reapply" && c.path === radio.path;
		const f1 = await act.fence(s, "timeout", locked, () => true);
		if (!f1.ok) throw new Error(f1.reason);
		expect((await f1.fence.reply).kind).toBe("lost");
		const f2 = await act.fence(s, "timeout", locked, () => true);
		if (!f2.ok) throw new Error(f2.reason);
		expect(await f2.fence.reply).toMatchObject({
			kind: "refused",
			reason: "version-mismatch",
		});
		const tries = [f1.fence.attempt, f2.fence.attempt];
		const committed = await appliedNow(act, s);
		expect(committed.fence).toBe(f1.fence.attempt.nonce);
		expect(afterFence(null, tries, committed, await act.held())).toBe(
			"fence-proven",
		);
		// Another writer's reapply keeps the user data, nonce included.
		expect(nm.operatorReapply(radio, addNote)).toBe("ok");
		const copied = await appliedNow(act, s);
		expect(copied.fence).toBe(f1.fence.attempt.nonce);
		expect(copied.v).toBe((f2.fence.attempt.p as bigint) + 1n);
		expect(afterFence(null, tries, copied, await act.held())).toBe(
			"fence-unproven",
		);
	});

	test("a restart fence takes no tick and claims nothing", async () => {
		const { act, nm, counter } = setup();
		const s = await bound(act);
		const { a: locked } = await lockHere(act, s);
		const ticks = radioReapplies(nm, counter?.path as string).length;
		const f = await act.fence(s, "restart", locked, () => true);
		if (!f.ok) throw new Error(f.reason);
		await f.fence.reply;
		expect(radioReapplies(nm, counter?.path as string)).toHaveLength(ticks);
		expect(f.fence.attempt.p).toBeNull();
		const a = await appliedNow(act, s);
		expect(afterFence(null, [f.fence.attempt], a, await act.held())).toBe(
			"fence-unclaimed",
		);
	});
});

describe("the owned file across restarts", () => {
	test("a restarted backend under the same NetworkManager keeps its lock", async () => {
		const { act, nm, store } = setup();
		const s = await bound(act);
		const { a } = await lockHere(act, s);
		act.dispose();
		const next = actuatorFor(nm, store, "c0ffee02");
		const s2 = await bound(next);
		expect(next.owned(s2)).toEqual({
			activeConnection: a.activeConnection,
			versionId: a.v,
		});
		const fresh = actuatorFor(nm, memStore(), "c0ffee03");
		expect(fresh.owned(await bound(fresh))).toBeNull();
	});

	test("a file from another NetworkManager instance owns nothing", async () => {
		const { act, nm, store } = setup();
		await lockHere(act, await bound(act));
		nm.restartNm();
		const next = actuatorFor(nm, store, "c0ffee02");
		expect(next.owned(await bound(next))).toBeNull();
	});

	test("the bus handing NetworkManager's old name to a new process owns nothing", async () => {
		const { act, nm, store } = setup();
		const s = await bound(act);
		await lockHere(act, s);
		const name = nm.owner;
		nm.reuseNameWithNewProcess();
		expect(nm.owner).toBe(name);
		nm.transport.emit("reconnected");
		const s2 = await bound(act);
		expect(s2.nm.process).not.toBe(s.nm.process);
		expect(act.owned(s2)).toBeNull();
		await act.record(s2, {
			activeConnection: s2.activeConnection,
			versionId: 99n,
		});
		expect(parseOwned(store.text)?.nm.process).toBe(s2.nm.process);
	});
});

describe("bindings and barriers", () => {
	test("a reconnect ends every binding until the next bind", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const adm = await sampled(act, s);
		nm.reuseNameWithNewProcess();
		nm.transport.emit("reconnected");
		expect(await act.write(s, { kind: "lock" }, adm, FREE)).toEqual({
			ok: false,
			reason: "station-changed",
		});
		expect(nm.reapplies).toEqual([]);
		expect(await act.sample(s)).toMatchObject({
			ok: false,
			reason: "teardown",
		});
		const s2 = await bound(act);
		expect(s2.activeConnection).toBe(radio.active as string);
		expect((await act.sample(s2)).ok).toBe(true);
	});

	test("a reconnect to the same NetworkManager keeps a write's barrier", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		const sent = await act.write(
			s,
			{ kind: "lock" },
			await sampled(act, s),
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		await sent.write.reply;
		nm.transport.emit("reconnected");
		const s2 = await bound(act);
		expect(s2.nm).toEqual(s.nm);
		expect(
			await act.write(s2, { kind: "lock" }, await sampled(act, s2), FREE),
		).toEqual({ ok: false, reason: "barrier" });
	});

	test("a teardown before the provenance read ends the barrier once a live read shows it", async () => {
		const { act, nm, radio } = setup();
		const s = await bound(act);
		const sent = await act.write(
			s,
			{ kind: "lock" },
			await sampled(act, s),
			FREE,
		);
		if (!sent.ok) throw new Error(sent.reason);
		await sent.write.reply;
		expect(await act.release(sent.write)).toBe(false);
		nm.reactivate(radio, O);
		expect(await act.applied(s)).toMatchObject({
			ok: false,
			reason: "teardown",
		});
		const s2 = await bound(act);
		const adm = await sampled(act, s2);
		expect(await act.write(s2, { kind: "lock" }, adm, FREE)).toEqual({
			ok: false,
			reason: "barrier",
		});
		expect(await act.release(sent.write)).toBe(true);
		expect((await act.write(s2, { kind: "lock" }, adm, FREE)).ok).toBe(true);
	});

	test("a binding has ended only when a live read shows it", async () => {
		const cases: [string, (f: ReturnType<typeof setup>) => void, boolean][] = [
			["nothing", () => {}, false],
			["link loss", (f) => f.nm.linkLoss(f.radio), false],
			["bus reconnect", (f) => f.nm.transport.emit("reconnected"), false],
			["bus down", (f) => void f.nm.transport.disconnect(), false],
			["new activation", (f) => f.nm.reactivate(f.radio, O), true],
			[
				"new activation, the old client network still listed",
				(f) => {
					const kept = [...f.nm.clientOf(f.radio).networks];
					f.nm.reactivate(f.radio, O);
					for (const [k, v] of kept) f.nm.clientOf(f.radio).networks.set(k, v);
				},
				true,
			],
			[
				"activation unread",
				(f) => {
					f.nm.dropCall = (c) =>
						c.member === "Get" && (c.args ?? []).includes("ActiveConnection");
				},
				false,
			],
			["NetworkManager restart", (f) => f.nm.restartNm(), true],
			["reused name", (f) => f.nm.reuseNameWithNewProcess(), true],
			[
				"reused name and paths, the client network kept",
				(f) => {
					const { active } = f.radio;
					const kept = [...f.nm.clientOf(f.radio).networks];
					f.nm.reuseNameWithNewProcess();
					// A name is only reused across a bus restart.
					f.nm.transport.emit("reconnected");
					f.radio.active = active;
					for (const [k, v] of kept) f.nm.clientOf(f.radio).networks.set(k, v);
				},
				true,
			],
			[
				"NetworkManager gone",
				(f) => {
					f.nm.owner = null;
				},
				true,
			],
			["device gone", (f) => void f.nm.devices.delete(f.radio.path), true],
			[
				"another ifindex",
				(f) => {
					f.radio.ifindex = 9;
				},
				true,
			],
			[
				"client restart",
				(f) => f.nm.restartClientKeepingActivation(f.radio),
				true,
			],
			[
				"client network gone",
				(f) => f.nm.clientOf(f.radio).networks.clear(),
				true,
			],
			[
				"process unreadable",
				(f) => {
					f.nm.processStarts.clear();
					f.nm.transport.emit("reconnected");
				},
				false,
			],
		];
		for (const [name, change, over] of cases) {
			const f = setup();
			const s = await bound(f.act);
			change(f);
			expect([name, await f.act.ended(s)]).toEqual([name, over]);
		}
	});

	test("reads the state of every client interface, and nothing when one is unread", async () => {
		const { act, nm, radio } = setup();
		const two = nm.addWifi({
			iface: "wlan1",
			permMac: "02:11:22:33:44:66",
			ifindex: 4,
			aps: [O, X, Y],
			at: X,
		});
		const box = await act.clientBox();
		if (box === null) throw new Error("no box");
		expect(box.interfaces.map((i) => i.ifname).sort()).toEqual([
			"wlan0",
			"wlan1",
		]);
		nm.startAttempt(two, O);
		expect([...((await act.clientStates(box)) ?? [])].sort()).toEqual([
			["wlan0", "completed"],
			["wlan1", "authenticating"],
		]);
		const client = nm.clientOf(radio);
		const { state, ifname } = client;
		client.state = 5 as never;
		expect(await act.clientStates(box)).toBeNull();
		client.state = state;
		client.ifname = 5 as never;
		expect(await act.clientBox()).toBeNull();
		client.ifname = ifname;
		nm.clients.delete(radio.client as string);
		expect(await act.clientStates(box)).toBeNull();
		nm.clientOwner = null;
		expect(await act.clientStates(box)).toBeNull();
		expect(await act.clientBox()).toBeNull();
	});

	test("two radios' records written at once both survive", async () => {
		const { act, nm } = setup();
		nm.addWifi({
			iface: "wlan1",
			permMac: "02:11:22:33:44:66",
			ifindex: 4,
			aps: [O, X, Y],
			at: X,
		});
		let written: string | null = null;
		const slow: OwnedStore = {
			read: async () => null,
			write: async (t) => {
				await new Promise((r) => setTimeout(r, 1));
				written = t;
			},
		};
		const two = actuatorFor(nm, slow, "c0ffee09");
		const s1 = await bound(two);
		const r2 = await two.bind({
			ifname: "wlan1",
			ifindex: 4,
			permMac: "02:11:22:33:44:66",
		});
		if (!r2.ok) throw new Error(r2.reason);
		const s2 = r2.value;
		await Promise.all([
			two.record(s1, { activeConnection: s1.activeConnection, versionId: 7n }),
			two.record(s2, { activeConnection: s2.activeConnection, versionId: 8n }),
		]);
		expect(Object.keys(parseOwned(written)?.devices ?? {}).sort()).toEqual(
			[s1.device, s2.device].sort(),
		);
		expect(two.owned(s1)?.versionId).toBe(7n);
		expect(two.owned(s2)?.versionId).toBe(8n);
		two.dispose();
		act.dispose();
	});

	test("a client network that is not the interface's current one is not bound", async () => {
		const { act, nm, radio } = setup();
		nm.clientOf(radio).current = `${radio.client}/Networks/9`;
		expect(await act.bind(RADIO)).toMatchObject({
			ok: false,
			reason: "client-network-unknown",
		});
	});

	test("a link loss under a kept activation still binds, so an owned lock can be cleared", async () => {
		const { act, nm, radio, store } = setup();
		const { a } = await lockHere(act, await bound(act));
		nm.linkLoss(radio);
		act.dispose();
		const next = actuatorFor(nm, store, "c0ffee02");
		const s = await bound(next);
		expect(s.network).toBe(nm.networkOf(radio));
		expect(next.owned(s)?.versionId).toBe(a.v);
		expect((await next.sample(s)).ok).toBe(true);
	});

	test("a client network gone under a kept activation ends the barrier", async () => {
		for (const gone of ["network", "client"] as const) {
			const { act, nm, radio } = setup();
			const s = await bound(act);
			const sent = await act.write(
				s,
				{ kind: "lock" },
				await sampled(act, s),
				FREE,
			);
			if (!sent.ok) throw new Error(sent.reason);
			await sent.write.reply;
			expect(await act.release(sent.write)).toBe(false);
			if (gone === "network") nm.clientOf(radio).networks.delete(s.network);
			else nm.restartClientKeepingActivation(radio);
			expect(radio.active).toBe(s.activeConnection);
			expect(await act.release(sent.write)).toBe(true);
			act.dispose();
		}
	});

	test("a client network replaced while the current one is read is not bound", async () => {
		const { act, nm, radio } = setup();
		nm.linkLoss(radio);
		const c = nm.clientOf(radio);
		c.afterCurrentRead = () => {
			c.networks = new Map([[`${radio.client}/Networks/9`, null]]);
		};
		expect(await act.bind(RADIO)).toMatchObject({
			ok: false,
			reason: "client-network-unknown",
		});
	});

	test("a radio that rejoins after a link loss reads its network as current again", async () => {
		const { act, nm, radio } = setup();
		nm.linkLoss(radio);
		nm.startAttempt(radio, O);
		nm.finishAttempt(radio);
		expect(nm.clientOf(radio).current).toBeUndefined();
		const s = await bound(act);
		expect((await sampled(act, s)).k1).toHaveLength(1);
	});

	test("reads through an old binding end after a reconnect", async () => {
		const { act, nm } = setup();
		const ended = async (s: Station) => {
			expect(await act.applied(s)).toMatchObject({
				ok: false,
				reason: "teardown",
			});
			expect(await act.client(s)).toMatchObject({
				ok: false,
				reason: "teardown",
			});
			expect(await act.accessPoints(s)).toBeNull();
		};
		// The same daemon: nothing is read until the next bind checks it.
		const s = await bound(act);
		nm.transport.emit("reconnected");
		await ended(s);
		// A new daemon under the old name, its first paths reused.
		const s2 = await bound(act);
		expect((await act.client(s2)).ok).toBe(true);
		nm.reuseNameWithNewProcess();
		nm.transport.emit("reconnected");
		await ended(s2);
	});

	test("an old NetworkManager's record finishing after a restart leaves the new one's file", async () => {
		const { nm } = setup();
		const store = memStore();
		let open: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			open = r;
		});
		let gated = true;
		const slow: OwnedStore = {
			read: store.read,
			write: async (t) => {
				if (gated) {
					gated = false;
					await gate;
				}
				await store.write(t);
			},
		};
		const act = actuatorFor(nm, slow, "c0ffee09");
		const s = await bound(act);
		const old = act.record(s, {
			activeConnection: s.activeConnection,
			versionId: 5n,
		});
		nm.restartNm();
		const rebinding = act.bind(RADIO);
		await new Promise((r) => setTimeout(r, 5));
		open();
		await old;
		const r = await rebinding;
		if (!r.ok) throw new Error(r.reason);
		const s2 = r.value;
		expect(s2.nm.process).not.toBe(s.nm.process);
		expect(act.owned(s2)).toBeNull();
		await act.record(s2, {
			activeConnection: s2.activeConnection,
			versionId: 6n,
		});
		expect(act.owned(s2)?.versionId).toBe(6n);
		expect(parseOwned(store.text)?.nm.process).toBe(s2.nm.process);
		act.dispose();
	});
});

describe("scans and access points", () => {
	test("the scan we asked for last, with its end; not one refused or out of turn", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		const w = [...nm.devices.values()].find((d) => d.kind === "wifi");
		if (!w) throw new Error("no radio");
		const ssid = new TextEncoder().encode("venue");
		w.lastScan = 4_000n;
		expect(await act.ownScan(s)).toBeNull();
		nm.now = 10_000;
		expect(await act.requestScan(s, ssid)).toBe("requested");
		// Still the end of an earlier scan.
		expect(await act.ownScan(s)).toEqual({ askedMs: 10_000, endedMs: 4_000 });
		w.lastScan = 15_100n;
		expect(await act.ownScan(s)).toEqual({ askedMs: 10_000, endedMs: 15_100 });
		nm.now = 12_000;
		expect(await act.requestScan(s, ssid)).toBe("spacing");
		nm.now = 20_000;
		nm.refuse = (call) => {
			if (call.member === "RequestScan") throw busError("x.y.Z", "no");
			return false;
		};
		expect(await act.requestScan(s, ssid)).toBe("refused");
		expect(await act.ownScan(s)).toEqual({ askedMs: 10_000, endedMs: 15_100 });
	});

	test("no second request while the scan of the first one runs, for at most 15 s", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		const ssid = new TextEncoder().encode("venue");
		for (const d of nm.devices.values()) d.lastScan = 9_999n;
		nm.now = 10_000;
		expect(await act.requestScan(s, ssid)).toBe("requested");
		nm.now = 24_999;
		expect(await act.requestScan(s, ssid)).toBe("spacing");
		expect(await act.ownScan(s)).toMatchObject({ askedMs: 10_000 });
		nm.now = 25_000;
		expect(await act.requestScan(s, ssid)).toBe("requested");
		expect(await act.ownScan(s)).toMatchObject({ askedMs: 25_000 });
		// It ended: the plain 8 s again.
		for (const d of nm.devices.values()) d.lastScan = 25_000n;
		nm.now = 33_000;
		expect(await act.requestScan(s, ssid)).toBe("requested");
		expect(nm.scans).toHaveLength(3);
		// Two at the same time: one goes out.
		for (const d of nm.devices.values()) d.lastScan = 33_000n;
		nm.now = 41_000;
		const both = [act.requestScan(s, ssid), act.requestScan(s, ssid)];
		expect(await Promise.all(both)).toEqual(["requested", "spacing"]);
		// Whether it ended cannot be read: no request.
		nm.now = 50_000;
		nm.refuse = (call) => {
			if (call.member === "Get") throw busError("x.y.Z", "no");
			return false;
		};
		expect(await act.requestScan(s, ssid)).toBe("spacing");
	});

	test("a scan belongs to its radio, and needs an end that can be read", async () => {
		const { act, nm, radio } = setup();
		const second = {
			ifname: "wlan1",
			ifindex: 4,
			permMac: "02:11:22:33:44:66",
		};
		nm.addWifi({
			iface: second.ifname,
			permMac: second.permMac,
			ifindex: second.ifindex,
			aps: [O, X],
			at: X,
		});
		const s = await bound(act);
		const other = await act.bind(second);
		if (!other.ok) throw new Error(other.reason);
		const ssid = new TextEncoder().encode("venue");
		for (const d of nm.devices.values()) d.lastScan = 9_000n;
		nm.now = 8_500;
		expect(await act.requestScan(s, ssid)).toBe("requested");
		expect(await act.ownScan(s)).not.toBeNull();
		expect(await act.ownScan(other.value)).toBeNull();
		nm.refuse = (call) => {
			if (call.member === "Get") throw busError("x.y.Z", "no");
			return false;
		};
		expect(await act.ownScan(s)).toBeNull();
		// The radio was replaced while the request was out.
		nm.now = 20_000;
		nm.refuse = (call) => {
			if (call.member === "RequestScan") radio.ifindex = 9;
			return false;
		};
		expect(await act.requestScan(s, ssid)).toBe("requested");
		nm.refuse = null;
		radio.ifindex = RADIO.ifindex;
		expect(await act.ownScan(s)).toEqual({ askedMs: 8_500, endedMs: 9_000 });
	});

	test("after NetworkManager restarts, no scan of ours counts until a new one", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		const ssid = new TextEncoder().encode("venue");
		nm.now = 10_000;
		expect(await act.requestScan(s, ssid)).toBe("requested");
		for (const d of nm.devices.values()) d.lastScan = 12_000n;
		expect(await act.ownScan(s)).not.toBeNull();
		nm.restartNm();
		const s2 = await bound(act);
		for (const d of nm.devices.values()) d.lastScan = 12_000n;
		expect(await act.ownScan(s2)).toBeNull();
		expect(await act.ownScan(s)).toBeNull();
		expect(await act.requestScan(s2, ssid)).toBe("requested");
		expect(await act.ownScan(s2)).toEqual({ askedMs: nm.now, endedMs: 12_000 });
	});

	test("reads the access point list; scans at most every 8 s", async () => {
		const { act, nm } = setup();
		const s = await bound(act);
		const { act: other, nm: model } = setup();
		const t = await bound(other);
		const w = [...model.devices.values()].find((d) => d.kind === "wifi");
		if (!w) throw new Error("no radio");
		expect(await other.lastScan(t)).toBe(-1);
		w.lastScan = 123_456_789n;
		expect(await other.lastScan(t)).toBe(123_456_789);
		(w.aps[0] as ModelAp).flags = [0, 1, 2];
		(w.aps[1] as ModelAp).frequency = 2437;
		expect((await other.accessPoints(t))?.slice(0, 2)).toEqual([
			{
				path: expect.any(String),
				bssid: O,
				ssid: new TextEncoder().encode("venue"),
				security: { wpaFlags: 1, rsnFlags: 2, privacy: false },
				strength: 70,
				frequency: 5180,
				lastSeen: expect.any(Number),
			},
			{
				path: expect.any(String),
				bssid: X,
				ssid: new TextEncoder().encode("venue"),
				security: { wpaFlags: 0, rsnFlags: 0x188, privacy: true },
				strength: 70,
				frequency: 2437,
				lastSeen: expect.any(Number),
			},
		]);
		// One has left the list between the two reads: the others still count.
		const gone = (w.aps[2] as ModelAp).path;
		model.refuse = (call) => {
			if (call.path === gone)
				throw busError("org.freedesktop.DBus.Error.UnknownObject", gone);
			return false;
		};
		expect((await other.accessPoints(t))?.map((a) => a.bssid)).toEqual([O, X]);
		model.refuse = null;
		expect((await act.accessPoints(s))?.map((a) => a.bssid)).toEqual([O, X, Y]);
		// A part that is missing or of another type: none of it is used.
		for (const without of ["Flags", "WpaFlags", "RsnFlags"])
			for (const value of [
				null,
				variant("s", "0"),
				variant("d", 1.5),
				variant("i", -1),
				variant("d", 2 ** 32),
				variant("d", Number.NaN),
				variant("t", 2n),
			]) {
				nm.apSecurity = { [without]: value };
				expect((await act.accessPoints(s))?.map((a) => a.security)).toEqual([
					null,
					null,
					null,
				]);
			}
		nm.apSecurity = {};
		expect((await act.accessPoints(s))?.[0]?.security).toEqual({
			wpaFlags: 0,
			rsnFlags: 0x188,
			privacy: true,
		});
		const ssid = new TextEncoder().encode("venue");
		expect(await act.requestScan(s, ssid)).toBe("requested");
		for (const d of nm.devices.values()) d.lastScan = BigInt(nm.now);
		nm.now += 7_000;
		expect(await act.requestScan(s, ssid)).toBe("spacing");
		nm.now += 1_000;
		expect(await act.requestScan(s, ssid)).toBe("requested");
		expect(nm.scans).toHaveLength(2);
	});
});

describe("the production helpers", () => {
	test("the owned file: a 0700 directory, a 0600 file, replaced whole", async () => {
		const root = await mkdtemp(join(tmpdir(), "roaming-owned-"));
		try {
			const dir = join(root, "wifi-roaming");
			const store = ownedFileStore(dir);
			expect(await store.read()).toBeNull();
			await store.write("one");
			await store.write("two");
			expect(await store.read()).toBe("two");
			expect((await stat(dir)).mode & 0o777).toBe(0o700);
			expect((await stat(join(dir, "owned.json"))).mode & 0o777).toBe(0o600);
			expect(await readdir(dir)).toEqual(["owned.json"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("two radios recorded at once through the file store both survive", async () => {
		const root = await mkdtemp(join(tmpdir(), "roaming-owned-"));
		try {
			const { nm } = setup();
			nm.addWifi({
				iface: "wlan1",
				permMac: "02:11:22:33:44:66",
				ifindex: 4,
				aps: [O, X, Y],
				at: X,
			});
			const store = ownedFileStore(join(root, "wifi-roaming"));
			const act = actuatorFor(nm, store, "c0ffee0a");
			const s1 = await bound(act);
			const r2 = await act.bind({
				ifname: "wlan1",
				ifindex: 4,
				permMac: "02:11:22:33:44:66",
			});
			if (!r2.ok) throw new Error(r2.reason);
			await Promise.all([
				act.record(s1, {
					activeConnection: s1.activeConnection,
					versionId: 7n,
				}),
				act.record(r2.value, {
					activeConnection: r2.value.activeConnection,
					versionId: 8n,
				}),
			]);
			expect(
				Object.keys(parseOwned(await store.read())?.devices ?? {}).sort(),
			).toEqual([s1.device, r2.value.device].sort());
			act.dispose();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("nonces are 32 lower-case hex and fresh", () => {
		const a = randomNonce();
		expect(a).toMatch(/^[0-9a-f]{32}$/);
		expect(randomNonce()).not.toBe(a);
	});

	test("the installed version is read from dpkg's status file", async () => {
		const root = await mkdtemp(join(tmpdir(), "roaming-dpkg-"));
		try {
			const status = join(root, "status");
			await writeFile(
				status,
				"Package: network-manager\nStatus: install ok installed\nVersion: 1.52.1-1+ceralive.1\n\n",
			);
			expect(await installedNmVersion(status)).toBe("1.52.1-1+ceralive.1");
			expect(await installedNmVersion(join(root, "absent"))).toBeNull();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("the box's Wi-Fi radios", () => {
	const two = () => {
		const all = setup();
		const other = all.nm.addWifi({
			iface: "wlan1",
			permMac: "02:11:22:33:44:66",
			ifindex: 4,
			aps: [O, X],
			at: X,
		});
		return { ...all, other };
	};

	test("lists every activated station, each ready to be bound", async () => {
		const { act, radio, other } = two();
		const list = await act.wifiRadios();
		expect(list).toEqual([
			{
				identity: RADIO,
				activeConnection: radio.active as string,
				ssid: new TextEncoder().encode("venue"),
			},
			{
				identity: {
					ifname: "wlan1",
					ifindex: 4,
					permMac: "02:11:22:33:44:66",
				},
				activeConnection: other.active as string,
				ssid: new TextEncoder().encode("venue"),
			},
		]);
		for (const r of list ?? [])
			expect((await act.bind(r.identity)).ok).toBe(true);
	});

	test("not one that is not activated, not an access point, not one without a name in the kernel", async () => {
		const names = async (act: NmActuator) =>
			(await act.wifiRadios())?.map((r) => r.identity.ifname);
		const a = two();
		a.other.state = 60;
		expect(await names(a.act)).toEqual(["wlan0"]);
		const b = two();
		b.other.mode = 3;
		expect(await names(b.act)).toEqual(["wlan0"]);
		const c = two();
		c.nm.sysfsIfindex = (i) => (i === "wlan1" ? null : 3);
		expect(await names(c.act)).toEqual(["wlan0"]);
		const d = two();
		d.other.permMac = "";
		expect(await names(d.act)).toEqual(["wlan0"]);
	});

	test("a read that fails is no shorter list", async () => {
		const a = two();
		a.nm.beforeEach = (m) => {
			if (m.member === "GetAppliedConnection" && m.path === a.other.path)
				a.other.applied = null;
		};
		expect(await a.act.wifiRadios()).toBeNull();
		const n = two();
		n.nm.beforeEach = (m) => {
			if (m.member === "GetAppliedConnection" && m.path === n.other.path)
				n.nm.reactivate(n.other, X);
		};
		expect(await n.act.wifiRadios()).toBeNull();
		const b = two();
		b.nm.beforeEach = (m) => {
			if (m.member === "GetAll") b.nm.owner = null;
		};
		expect(await b.act.wifiRadios()).toBeNull();
		const c = two();
		c.nm.owner = null;
		expect(await c.act.wifiRadios()).toBeNull();
	});

	test("a radio without an SSID in its connection still counts", async () => {
		const { act, radio } = setup();
		radio.applied =
			radio.applied?.map(([n, props]) => [
				n,
				props.filter(([k]) => k !== "ssid"),
			]) ?? null;
		expect((await act.wifiRadios())?.map((r) => r.ssid)).toEqual([
			new Uint8Array(),
		]);
	});
});
