import { describe, expect, test } from "bun:test";

import { variant } from "@ceralive/modem-control/transport";

import {
	type Applied,
	admitWrite,
	afterFence,
	appliedOf,
	buildBssidWrite,
	buildFence,
	buildProbe,
	buildTick,
	classify,
	classifyReply,
	commitOf,
	confirmWrite,
	type DecidedOn,
	decidedOn,
	dpkgStatusVersion,
	FENCE_KEY,
	type FenceAttempt,
	formatMarker,
	type KernelEntry,
	MARKER_KEY,
	type NmInstance,
	ownedPairOf,
	PROBE_VERSION_ID,
	parseMarker,
	parseOwned,
	parseStationDump,
	probeAnswer,
	provenBy,
	qualifiedBuild,
	REAPPLY_FLAGS,
	readMismatch,
	reapplyArgs,
	type Sample,
	type SentWrite,
	type Settings,
	sameRoster,
	serializeOwned,
	settingsBssid,
	settingsUserData,
	settingsWifi,
	singleAssociation,
} from "./actuator-rules.ts";

const O = "AA:00:00:00:00:01";
const X = "AA:00:00:00:00:02";
const Y = "AA:00:00:00:00:03";
const AC = "/org/freedesktop/NetworkManager/ActiveConnection/4";
const INSTANCE = "a1b2c3d4";

function settings(bssid: string | null, data: Record<string, string> = {}) {
	const s: [string, [string, ReturnType<typeof variant>][]][] = [
		["connection", [["id", variant("s", "venue")]]],
		[
			"802-11-wireless",
			[
				["ssid", variant("ay", new TextEncoder().encode("venue"))],
				...(bssid === null
					? []
					: [
							[
								"bssid",
								variant(
									"ay",
									new Uint8Array(
										bssid.split(":").map((h) => Number.parseInt(h, 16)),
									),
								),
							] as [string, ReturnType<typeof variant>],
						]),
			],
		],
	];
	if (Object.keys(data).length > 0)
		s.push([
			"user",
			[
				[
					"data",
					variant(
						"a{ss}",
						Object.entries(data).map(([k, x]) => [k, x]),
					),
				],
			],
		]);
	return s as Settings;
}

function applied(
	v: bigint,
	bssid: string | null,
	data: Record<string, string> = {},
	ac = AC,
): Applied {
	return appliedOf(settings(bssid, data), v, ac);
}

const entry = (mac: string, t: number, authorized = true): KernelEntry => ({
	mac,
	authorized,
	tdls: false,
	assocAtMs: t,
});

function sample(over: Partial<Sample> & { a?: Applied } = {}): Sample {
	const a = over.a ?? applied(10n, null);
	return {
		k1: [entry(O, 5000)],
		a1: a,
		state: "completed",
		readback: a.bssid,
		a2: a,
		k2: [entry(O, 5000)],
		...over,
	};
}

const mark = (seq: number, bssid: string | null) =>
	formatMarker({ instance: INSTANCE, seq, bssid });

describe("marker", () => {
	test("v1:<instance>:<seq>:<bssid or none>, round trip", () => {
		expect(mark(7, O)).toBe(`v1:${INSTANCE}:7:${O}`);
		expect(mark(8, null)).toBe(`v1:${INSTANCE}:8:none`);
		expect(parseMarker(mark(7, O))).toEqual({
			instance: INSTANCE,
			seq: 7,
			bssid: O,
		});
		expect(parseMarker(mark(8, null))).toEqual({
			instance: INSTANCE,
			seq: 8,
			bssid: null,
		});
		for (const bad of [
			"v1:a1b2c3d4:7",
			"v2:a1b2c3d4:7:none",
			"v1:XYZ:1:none",
			"",
		])
			expect(parseMarker(bad)).toBeNull();
	});
});

describe("the kernel's station table", () => {
	const dump = [
		"Station aa:00:00:00:00:01 (on wlan0)",
		"\tinactive time:\t20 ms",
		"\tauthorized:\tyes",
		"\tassociated at [boottime]:\t12.345s",
		"\tassociated at:\t1700000000000 ms",
		"\tTDLS peer:\tno",
		"Station aa:00:00:00:00:09 (on wlan0)",
		"\tauthorized:\tyes",
		"\tassociated at [boottime]:\t13.000s",
		"\tTDLS peer:\tyes",
	].join("\n");

	test("entries, TDLS peers apart, association time at boottime", () => {
		const e = parseStationDump(dump);
		expect(e).toEqual([
			{ mac: O, authorized: true, tdls: false, assocAtMs: 12_345 },
			{
				mac: "AA:00:00:00:00:09",
				authorized: true,
				tdls: true,
				assocAtMs: 13_000,
			},
		]);
		expect(singleAssociation(e ?? [])).toEqual({ bssid: O, t: 12_345 });
	});

	test("an entry still associating (T = 0) or not authorized counts as absent", () => {
		expect(singleAssociation([entry(X, 0)])).toBeNull();
		expect(singleAssociation([entry(X, 9000, false)])).toBeNull();
		expect(singleAssociation([entry(O, 5000), entry(X, 0)])).toBeNull();
		expect(singleAssociation([])).toBeNull();
		expect(parseStationDump("")).toEqual([]);
		expect(parseStationDump("garbage")).toBeNull();
	});
});

describe("settled(L, lock): five bracketed reads", () => {
	test("settled(O, unset) and settled(O, O)", () => {
		expect(classify(sample())).toMatchObject({
			phase: "settled",
			position: { bssid: O, t: 5000 },
			lock: null,
			v: 10n,
		});
		const locked = applied(11n, O);
		expect(classify(sample({ a: locked }))).toMatchObject({
			phase: "settled",
			lock: O,
		});
	});

	test("the client rejected NetworkManager's write: applied X, read-back absent", () => {
		const a = applied(11n, X);
		const c = classify(sample({ a, readback: null }));
		expect(c.mismatch).toBe(true);
		expect(c.phase).toBe("unsettled");
	});

	test("a completed sample on O mixed with a kernel read on X fails K1 or K2", () => {
		expect(classify(sample({ k2: [entry(X, 6000)] })).phase).toBe("unsettled");
		expect(classify(sample({ k1: [entry(X, 0, false)] })).phase).toBe(
			"unsettled",
		);
		// The same BSS on a new association between K1 and K2.
		expect(classify(sample({ k2: [entry(O, 5100)] })).phase).toBe("unsettled");
	});

	test("A1 and A2 on different versions: not bracketed, no mismatch claimed", () => {
		const c = classify(
			sample({ a1: applied(10n, null), a2: applied(11n, X), readback: X }),
		);
		expect(c).toMatchObject({
			bracketed: false,
			mismatch: false,
			phase: "unsettled",
		});
	});

	test("an attempt, and link loss whatever the kernel lists", () => {
		for (const state of ["authenticating", "associating", "4way_handshake"])
			expect(classify(sample({ state })).phase).toBe("attempt");
		for (const state of ["disconnected", "inactive", "scanning"])
			expect(classify(sample({ state })).phase).toBe("link-loss");
		// A PTK rekey keeps `completed`: not an attempt.
		expect(classify(sample({ state: "completed" })).phase).toBe("settled");
	});
});

describe("read before write", () => {
	const owned = { activeConnection: AC, versionId: 11n };

	test("a lock names the BSS of its admission settled(L, unset)", () => {
		const w = admitWrite({ kind: "lock" }, sample(), null);
		expect(w).toMatchObject({
			kind: "lock",
			target: O,
			va: 10n,
			origin: { bssid: O, t: 5000 },
		});
		// The radio roamed to Y before the admission read: the lock names Y.
		const moved = sample({ k1: [entry(Y, 7000)], k2: [entry(Y, 7000)] });
		expect(admitWrite({ kind: "lock" }, moved, null)).toMatchObject({
			target: Y,
		});
	});

	test("a move goes only from the operation's origin, settled(O, O) owned or settled(O, unset)", () => {
		expect(
			admitWrite({ kind: "move", target: X, origin: O }, sample(), null),
		).toMatchObject({
			kind: "move",
			target: X,
		});
		const locked = sample({ a: applied(11n, O) });
		expect(
			admitWrite({ kind: "move", target: X, origin: O }, locked, owned),
		).toMatchObject({
			target: X,
			va: 11n,
		});
		// The stayer self-roamed before the admission read.
		const roamed = sample({ k1: [entry(Y, 7000)], k2: [entry(Y, 7000)] });
		expect(
			admitWrite({ kind: "move", target: X, origin: O }, roamed, null),
		).toBe("origin-moved");
		// An operator's lock, and an ambiguous one, are not this instance's to move.
		expect(
			admitWrite({ kind: "move", target: X, origin: O }, locked, null),
		).toBe("not-owned");
		expect(
			admitWrite({ kind: "move", target: X, origin: O }, locked, {
				activeConnection: AC,
				versionId: 9n,
			}),
		).toBe("not-owned");
		expect(
			admitWrite({ kind: "move", target: O, origin: O }, sample(), null),
		).toBe("no-change");
	});

	test("an unlocked radio with a stale applied lock is mismatched, not moved", () => {
		const stale = sample({ a: applied(11n, Y), readback: null });
		expect(
			admitWrite({ kind: "move", target: X, origin: O }, stale, null),
		).toBe("mismatched");
		expect(admitWrite({ kind: "lock" }, stale, null)).toBe("mismatched");
	});

	test("a clear only on an owned lock, on its recorded id, settled or not", () => {
		const lost = sample({
			a: applied(11n, O),
			state: "disconnected",
			k1: [],
			k2: [],
		});
		expect(admitWrite(clearOf(lost), lost, owned)).toMatchObject({
			kind: "clear",
			target: null,
			va: 11n,
		});
		expect(admitWrite(clearOf(lost), lost, null)).toBe("not-owned");
		expect(admitWrite(clearOf(sample()), sample(), owned)).toBe("not-locked");
		const other = sample({ a: applied(12n, O) });
		expect(admitWrite(clearOf(other), other, owned)).toBe("not-owned");
	});

	const clearOf = (s: Sample) => ({ kind: "clear", on: decidedOn(s) }) as const;

	test("a clear only on the activation, version and association it was decided on", () => {
		const here = sample({ a: applied(11n, O) });
		const { on } = clearOf(here);
		const admit = (change: Partial<DecidedOn>, s = here, pair = owned) =>
			admitWrite({ kind: "clear", on: { ...on, ...change } }, s, pair);
		expect(admit({})).toMatchObject({ kind: "clear", va: 11n });
		for (const change of [
			{ conn: "/other" },
			{ v: 10n },
			{ association: `${X} 5` },
			{ association: null },
			{ association: "lost" },
			{ association: "" },
		])
			expect([change, admit(change)]).toEqual([change, "association-changed"]);
		const there = here.k2.map((e) => ({ ...e, mac: X }));
		expect(admit({}, { ...here, k1: there, k2: there })).toBe(
			"association-changed",
		);
		// A new one on the same access point is another.
		const again = here.k2.map((e) => ({ ...e, assocAtMs: 777 }));
		expect(admit({}, { ...here, k1: again, k2: again })).toBe(
			"association-changed",
		);
	});

	test("no association, or one without a date, is equal to nothing, not even itself", () => {
		const here = sample({ a: applied(11n, O) });
		for (const assocAtMs of [null, 0]) {
			const k = here.k2.map((e) => ({ ...e, assocAtMs }));
			const s = { ...here, k1: k, k2: k };
			expect(admitWrite(clearOf(s), s, owned)).toBe("association-unknown");
		}
		const none = { ...here, k1: [], k2: [] };
		expect(admitWrite(clearOf(none), none, owned)).toBe("association-unknown");
		// Two of them, one without a date.
		const two = [...here.k2, { ...here.k2[0], assocAtMs: null } as never];
		const s = { ...here, k1: two, k2: two };
		expect(admitWrite(clearOf(s), s, owned)).toBe("association-unknown");
	});

	test("a lost link is compared as lost, whatever the kernel lists; a peer is no association", () => {
		const here = sample({ a: applied(11n, O) });
		const gone = { ...here, state: "disconnected", k1: [], k2: [] };
		const listed = { ...here, state: "disconnected" };
		expect(decidedOn(gone)).toEqual(decidedOn(listed));
		expect(admitWrite(clearOf(gone), listed, owned)).toMatchObject({
			kind: "clear",
		});
		expect(admitWrite(clearOf(gone), here, owned)).toBe("association-changed");
		expect(admitWrite(clearOf(here), gone, owned)).toBe("association-changed");
		const peer = {
			mac: Y,
			authorized: true,
			tdls: true,
			assocAtMs: null,
		};
		expect(decidedOn({ ...here, k2: [...here.k2, peer] })).toEqual(
			decidedOn(here),
		);
	});
});

describe("the wire", () => {
	test("a BSSID write sets the BSSID and its marker, and keeps the fence nonce", () => {
		const base = settings(null, { [FENCE_KEY]: "f".repeat(32), other: "kept" });
		const s = buildBssidWrite(base, {
			target: X,
			marker: { instance: INSTANCE, seq: 3, bssid: X },
		});
		expect(settingsBssid(s)).toBe(X);
		expect(Object.fromEntries(settingsUserData(s))).toEqual({
			[FENCE_KEY]: "f".repeat(32),
			other: "kept",
			[MARKER_KEY]: mark(3, X),
		});
		expect(() =>
			buildBssidWrite(base, {
				target: X,
				marker: { instance: INSTANCE, seq: 3, bssid: O },
			}),
		).toThrow("another BSSID");
		expect(() =>
			buildBssidWrite(settings(X), {
				target: X,
				marker: { instance: INSTANCE, seq: 3, bssid: X },
			}),
		).toThrow("no change");
	});

	test("a fence changes only its nonce; a tick only the counter's marker", () => {
		const base = settings(O, { [MARKER_KEY]: mark(2, O) });
		const f = buildFence(base, "1".repeat(32));
		expect(settingsBssid(f)).toBe(O);
		expect(settingsUserData(f).get(MARKER_KEY)).toBe(mark(2, O));
		expect(settingsUserData(f).get(FENCE_KEY)).toBe("1".repeat(32));
		expect(() => buildFence(base, "short")).toThrow("bad nonce");
		const t = buildTick([["connection", [["id", variant("s", "c")]]]], {
			instance: INSTANCE,
			seq: 1,
			bssid: null,
		});
		expect(settingsUserData(t).get(MARKER_KEY)).toBe(mark(1, null));
	});

	test("never version id 0, never an empty connection, only PRESERVE_EXTERNAL_IP, the wrong id only in the probe", () => {
		const s = settings(O);
		expect(REAPPLY_FLAGS).toBe(0x1);
		expect(reapplyArgs(s, 12n, "write")).toEqual([s as never, 12n, 0x1]);
		expect(() => reapplyArgs(s, 0n, "write")).toThrow("version id 0");
		expect(() => reapplyArgs([], 12n, "write")).toThrow("empty");
		expect(() => reapplyArgs(s, PROBE_VERSION_ID, "write")).toThrow("probe");
		expect(() => reapplyArgs(s, 12n, "probe")).toThrow("probe");
		expect(reapplyArgs(buildProbe(s, null), PROBE_VERSION_ID, "probe")[1]).toBe(
			PROBE_VERSION_ID,
		);
	});
});

describe("provenance", () => {
	test("V = P + 1, or every id between held by another active connection", () => {
		expect(provenBy(20n, 21n, new Set())).toBe(true);
		expect(provenBy(20n, 22n, new Set([21n]))).toBe(true);
		expect(provenBy(20n, 23n, new Set([21n]))).toBe(false);
		expect(provenBy(20n, 20n, new Set())).toBe(false);
		expect(provenBy(20n, 19n, new Set())).toBe(false);
	});

	const w: SentWrite = {
		kind: "move",
		target: X,
		va: 10n,
		activeConnection: AC,
		instance: INSTANCE,
		seq: 4,
		p: 20n,
	};

	test("a read shows the write pending, ours, another writer's, or a teardown", () => {
		expect(commitOf(w, applied(10n, null))).toBe("pending");
		expect(commitOf(w, applied(21n, X, { [MARKER_KEY]: mark(4, X) }))).toBe(
			"ours",
		);
		expect(commitOf(w, applied(21n, Y))).toBe("other");
		// A BSSID change that kept the marker (an `nmcli device modify`).
		expect(commitOf(w, applied(22n, Y, { [MARKER_KEY]: mark(4, X) }))).toBe(
			"other",
		);
		expect(
			commitOf(w, applied(21n, X, { [MARKER_KEY]: mark(4, X) }, "/ac/9")),
		).toBe("teardown");
	});

	test("confirmation: takeover first, then the read-back", () => {
		const ours = applied(21n, X, { [MARKER_KEY]: mark(4, X) });
		expect(confirmWrite(w, 21n, ours, X, ours)).toBe("took");
		expect(confirmWrite(w, 21n, ours, O, ours)).toBe("rejected");
		// Another writer's later version on the same BSS: the client agrees, but
		// the write no longer stands.
		const later = applied(22n, X, { [MARKER_KEY]: mark(9, X) });
		expect(confirmWrite(w, 21n, ours, X, later)).toBe("taken-over");
		const clear: SentWrite = { ...w, kind: "clear", target: null };
		const cleared = applied(21n, null, { [MARKER_KEY]: mark(4, null) });
		expect(confirmWrite(clear, 21n, cleared, null, cleared)).toBe("took");
		expect(confirmWrite(clear, 21n, cleared, X, cleared)).toBe("set-rejected");
		// An operator pin to Y right after the clear: a takeover, whatever the client says.
		const pin = applied(22n, Y, { [MARKER_KEY]: mark(4, null) });
		expect(confirmWrite(clear, 21n, cleared, Y, pin)).toBe("taken-over");
		expect(confirmWrite(clear, 21n, pin, Y, pin)).toBe("taken-over");
	});

	test("a bracketed read whose applied BSSID the client does not hold is a mismatch", () => {
		const ours = applied(21n, X, { [MARKER_KEY]: mark(4, X) });
		const later = applied(22n, Y, { [MARKER_KEY]: mark(9, Y) });
		expect(readMismatch(ours, X, ours)).toBe(false);
		expect(readMismatch(ours, O, ours)).toBe(true);
		expect(readMismatch(later, X, later)).toBe(true);
		// Not bracketed: the client read belongs to neither version.
		expect(readMismatch(ours, O, later)).toBe(false);
		expect(readMismatch(ours, undefined, ours)).toBeNull();
	});
});

describe("fences: each attempt proven only by its own nonce and tick", () => {
	const lock = applied(11n, O, { [MARKER_KEY]: mark(2, O) });
	const attempt = (nonce: string, p: bigint | null): FenceAttempt => ({
		nonce,
		p,
		va: 11n,
		activeConnection: AC,
		bssid: O,
		markerText: mark(2, O),
	});
	const n1 = "1".repeat(32);
	const n2 = "2".repeat(32);
	const fenced = (v: bigint, nonce: string) =>
		applied(v, O, { [MARKER_KEY]: mark(2, O), [FENCE_KEY]: nonce });

	test("a retry proven against its own tick", () => {
		const tries = [attempt(n1, 20n), attempt(n2, 30n)];
		expect(afterFence(null, tries, lock, new Set())).toBe("pending");
		expect(afterFence(null, tries, fenced(31n, n2), new Set())).toBe(
			"fence-proven",
		);
		expect(afterFence(null, tries, fenced(21n, n1), new Set())).toBe(
			"fence-proven",
		);
	});

	test("a reapply that keeps a fence's nonce and lands after a later retry's tick proves nothing", () => {
		// Fence 1 committed at 21 (its reply lost), retry 2 ticked 22, an
		// operator's reapply copied the user data at 23.
		const tries = [attempt(n1, 20n), attempt(n2, 22n)];
		expect(afterFence(null, tries, fenced(23n, n1), new Set([22n]))).toBe(
			"fence-unproven",
		);
	});

	test("a nonce two attempts share, an unknown nonce, or a moved BSSID or marker proves nothing", () => {
		expect(
			afterFence(
				null,
				[attempt(n1, 20n), attempt(n1, 30n)],
				fenced(31n, n1),
				new Set(),
			),
		).toBe("other");
		expect(
			afterFence(null, [attempt(n1, 20n)], fenced(21n, n2), new Set()),
		).toBe("other");
		const moved = applied(21n, X, {
			[MARKER_KEY]: mark(2, O),
			[FENCE_KEY]: n1,
		});
		expect(afterFence(null, [attempt(n1, 20n)], moved, new Set())).toBe(
			"other",
		);
	});

	test("a restart fence claims nothing; the request's own sequence means it committed", () => {
		expect(
			afterFence(null, [attempt(n1, null)], fenced(12n, n1), new Set()),
		).toBe("fence-unclaimed");
		const req: SentWrite = {
			kind: "move",
			target: X,
			va: 11n,
			activeConnection: AC,
			instance: INSTANCE,
			seq: 3,
			p: 19n,
		};
		const committed = applied(20n, X, { [MARKER_KEY]: mark(3, X) });
		expect(afterFence(req, [attempt(n1, 21n)], committed, new Set())).toBe(
			"request-committed",
		);
	});
});

describe("replies, the probe and the build", () => {
	const err = (name: string) => new Error(`${name}: text`);

	test("refusals commit nothing; a lost reply may still commit", () => {
		expect(
			classifyReply(
				err("org.freedesktop.NetworkManager.Device.VersionIdMismatch"),
			),
		).toMatchObject({
			kind: "refused",
			reason: "version-mismatch",
		});
		expect(
			classifyReply(
				err("org.freedesktop.NetworkManager.Device.IncompatibleConnection"),
			),
		).toMatchObject({
			reason: "incompatible",
		});
		expect(classifyReply(err("org.freedesktop.DBus.Error.NoReply")).kind).toBe(
			"lost",
		);
		expect(classifyReply(new Error("bus connection ended")).kind).toBe("lost");
	});

	test("the wrong-version probe tells stock from patched, and a change from either", () => {
		expect(
			probeAnswer(
				classifyReply(
					err("org.freedesktop.NetworkManager.Device.VersionIdMismatch"),
				),
			),
		).toBe("patched");
		expect(
			probeAnswer(
				classifyReply(
					err("org.freedesktop.NetworkManager.Device.IncompatibleConnection"),
				),
			),
		).toBe("stock");
		expect(probeAnswer({ kind: "success" })).toBe("changed");
	});

	test("only the fork's builds are qualified", () => {
		const ok = {
			daemon: "1.52.1",
			installed: "1.52.1-1+ceralive.1",
			exe: "/usr/sbin/NetworkManager",
		};
		expect(qualifiedBuild(ok)).toBe(true);
		expect(
			qualifiedBuild({ ...ok, installed: "1.52.1-1+deb13u1+ceralive.2" }),
		).toBe(true);
		// Stock packages, and the Debian version where the bus has only upstream's.
		expect(qualifiedBuild({ ...ok, installed: "1.52.1-1" })).toBe(false);
		expect(qualifiedBuild({ ...ok, installed: null })).toBe(false);
		expect(qualifiedBuild({ ...ok, daemon: "1.52.1-1+ceralive.1" })).toBe(
			false,
		);
		// Another minor series, or a daemon not of the installed upstream version.
		expect(
			qualifiedBuild({
				daemon: "1.54.0",
				installed: "1.54.0-1+ceralive.1",
				exe: ok.exe,
			}),
		).toBe(false);
		expect(qualifiedBuild({ ...ok, daemon: "1.52.0" })).toBe(false);
		expect(qualifiedBuild({ ...ok, daemon: null })).toBe(false);
		// The running binary was replaced on disk: the package is not what runs.
		expect(
			qualifiedBuild({ ...ok, exe: "/usr/sbin/NetworkManager (deleted)" }),
		).toBe(false);
		expect(qualifiedBuild({ ...ok, exe: null })).toBe(false);
		// A daemon built and started from elsewhere is not the package's.
		expect(
			qualifiedBuild({ ...ok, exe: "/usr/local/sbin/NetworkManager" }),
		).toBe(false);
	});

	test("the installed version comes from dpkg's status, installed packages only", () => {
		const status = [
			"Package: network-manager-dev",
			"Status: install ok installed",
			"Version: 9.9.9-1",
			"",
			"Package: network-manager",
			"Status: install ok installed",
			"Architecture: arm64",
			"Version: 1.52.1-1+ceralive.1",
			"",
			"Package: wpasupplicant",
			"Status: install ok installed",
			"Version: 2:2.10-24",
			"",
		].join("\n");
		expect(dpkgStatusVersion(status, "network-manager")).toBe(
			"1.52.1-1+ceralive.1",
		);
		expect(dpkgStatusVersion(status, "wpasupplicant")).toBe("2:2.10-24");
		expect(dpkgStatusVersion(status, "absent")).toBeNull();
		const removed = status.replace(
			"Package: network-manager\nStatus: install ok installed",
			"Package: network-manager\nStatus: deinstall ok config-files",
		);
		expect(dpkgStatusVersion(removed, "network-manager")).toBeNull();
		// A package held at its version (apt-mark hold) is still installed.
		const held = status.replace(
			"Package: network-manager\nStatus: install ok installed",
			"Package: network-manager\nStatus: hold ok installed",
		);
		expect(dpkgStatusVersion(held, "network-manager")).toBe(
			"1.52.1-1+ceralive.1",
		);
		expect(dpkgStatusVersion(null, "network-manager")).toBeNull();
	});
});

describe("the owned file", () => {
	const nm: NmInstance = { name: ":1.7", process: "812:4711", bootId: "b" };

	test("round trip, bound to one NetworkManager instance", () => {
		const text = serializeOwned({
			nm,
			devices: { "/dev/1": { activeConnection: AC, versionId: 11n } },
		});
		const f = parseOwned(text);
		expect(ownedPairOf(f, nm, "/dev/1")).toEqual({
			activeConnection: AC,
			versionId: 11n,
		});
		expect(ownedPairOf(f, { ...nm, name: ":1.8" }, "/dev/1")).toBeNull();
		expect(ownedPairOf(f, { ...nm, process: "900:1" }, "/dev/1")).toBeNull();
		expect(ownedPairOf(f, { ...nm, bootId: "c" }, "/dev/1")).toBeNull();
	});

	test("a missing or malformed file owns nothing", () => {
		expect(parseOwned(null)).toBeNull();
		expect(parseOwned("{")).toBeNull();
		expect(parseOwned('{"v":2}')).toBeNull();
		expect(
			parseOwned(
				JSON.stringify({
					v: 1,
					nm,
					devices: { d: { activeConnection: AC, versionId: "0" } },
				}),
			),
		).toBeNull();
	});
});

describe("the network an applied connection is for", () => {
	const wifi = (
		props: [string, ReturnType<typeof variant>][],
		security: [string, ReturnType<typeof variant>][] = [],
		extra: Settings = [],
	): Settings => [
		["802-11-wireless", props],
		["802-11-wireless-security", security],
		...extra,
	];

	test("its SSID bytes, band, channel and key management", () => {
		const ssid = new Uint8Array([0xff, 0x00, 0x41]);
		expect(
			settingsWifi(
				wifi(
					[
						["ssid", variant("ay", ssid)],
						["band", variant("s", "a")],
						["channel", variant("u", 36)],
					],
					[["key-mgmt", variant("s", "sae")]],
				),
			),
		).toEqual({ ssid, band: "a", channel: 36, keyMgmt: "sae", eap: false });
		expect(settingsWifi(wifi([["band", variant("s", "bg")]])).band).toBe("bg");
	});

	test("what is unset or of no use reads as unset", () => {
		const unset = {
			ssid: new Uint8Array(),
			band: null,
			channel: null,
			keyMgmt: "",
			eap: false,
		};
		expect(settingsWifi([])).toEqual(unset);
		expect(
			settingsWifi(
				wifi([
					["band", variant("s", "x")],
					["channel", variant("u", 0)],
				]),
			),
		).toEqual(unset);
	});

	test("enterprise authentication, by its key management or its setting", () => {
		for (const k of ["wpa-eap", "wpa-eap-suite-b-192", "ieee8021x"])
			expect(settingsWifi(wifi([], [["key-mgmt", variant("s", k)]])).eap).toBe(
				true,
			);
		expect(settingsWifi(wifi([], [], [["802-1x", []]])).eap).toBe(true);
		for (const k of ["wpa-psk", "sae", "owe", "none"])
			expect(settingsWifi(wifi([], [["key-mgmt", variant("s", k)]])).eap).toBe(
				false,
			);
	});
});

describe("the Wi-Fi client's interfaces", () => {
	const one = { path: "/i/1", ifname: "wlan0", ifindex: 3 };
	const two = { path: "/i/2", ifname: "wlan1", ifindex: 4 };
	const box = (...interfaces: (typeof one)[]) => ({
		client: ":1.7",
		interfaces,
	});

	test("are the same in any order, and not with any part of one changed", () => {
		expect(sameRoster(box(one, two), box(two, one))).toBe(true);
		expect(sameRoster(box(), box())).toBe(true);
		const other = { path: "/i/9", ifname: "wlan9", ifindex: 9 };
		for (const key of ["path", "ifname", "ifindex"] as const)
			expect([
				key,
				sameRoster(box(one, two), box(one, { ...two, [key]: other[key] })),
			]).toEqual([key, false]);
		expect(sameRoster(box(one), box(one, two))).toBe(false);
		expect(sameRoster(box(one, two), box(one))).toBe(false);
		expect(sameRoster(box(one), { ...box(one), client: ":1.8" })).toBe(false);
	});
});
