import { describe, expect, test } from "bun:test";
import type { Applied, KernelEntry, Sample } from "./actuator-rules.ts";
import {
	CANCEL_MS,
	judge,
	type Open,
	openedBy,
	waitsFor,
} from "./steer-operation.ts";

const O = "AA:00:00:00:00:01";
const X = "AA:00:00:00:00:02";
const Y = "AA:00:00:00:00:03";
const CONN = "/ac/1";
const T0 = 1_000;
const V = 20n;

const on = (bssid: string, t = T0): KernelEntry[] => [
	{ mac: bssid, authorized: true, tdls: false, assocAtMs: t },
];
const applied = (
	bssid: string | null,
	v = V,
	activeConnection = CONN,
): Applied => ({
	settings: [],
	v,
	activeConnection,
	bssid,
	marker: null,
	markerText: null,
	fence: null,
});

function read(p: {
	at: string | null;
	t?: number;
	lock: string | null;
	back?: string | null;
	state?: string;
	v?: bigint;
	conn?: string;
	a2?: Applied;
	k2?: KernelEntry[];
}): Sample {
	const k = p.at === null ? [] : on(p.at, p.t);
	const a = applied(p.lock, p.v, p.conn);
	return {
		k1: k,
		a1: a,
		state: p.state ?? "completed",
		readback: p.back === undefined ? p.lock : p.back,
		a2: p.a2 ?? a,
		k2: p.k2 ?? k,
	};
}

const move: Open = {
	kind: "move",
	conn: CONN,
	v: V,
	lock: X,
	from: { bssid: O, t: T0 },
	committedMs: 0,
};
const lock: Open = { ...move, kind: "lock", lock: O, committedMs: null };
const clear: Open = { ...move, kind: "clear", lock: null, committedMs: null };
const recovery: Open = {
	kind: "recovery",
	conn: CONN,
	v: V,
	lock: Y,
	from: null,
	committedMs: null,
};

describe("a move", () => {
	test("is over when the radio is settled on the target, with its lock", () => {
		expect(judge(move, read({ at: X, t: 1_500, lock: X }), 400)).toEqual({
			end: "settled",
			at: X,
		});
	});

	test("that has not started after 1 s is undone; before that it waits", () => {
		const still = read({ at: O, lock: X });
		expect(judge(move, still, CANCEL_MS - 1)).toEqual({ wait: true });
		expect(judge(move, still, CANCEL_MS)).toEqual({ clear: "not-started" });
		expect(judge({ ...move, committedMs: null }, still, 9_000)).toEqual({
			wait: true,
		});
	});

	test("that started runs on, however long the attempt takes", () => {
		for (const state of [
			"authenticating",
			"associating",
			"associated",
			"4way_handshake",
			"group_handshake",
		])
			expect(
				judge(move, read({ at: X, t: 1_500, lock: X, state }), 60_000),
			).toEqual({ wait: true });
	});

	test("a mixed read (completed, the kernel on two associations) decides nothing", () => {
		const s = read({ at: O, lock: X, k2: on(X, 1_500) });
		expect(judge(move, s, 5_000)).toEqual({ wait: true });
	});

	test("that lost the link is undone, whatever the kernel lists", () => {
		for (const state of ["disconnected", "inactive", "scanning"]) {
			expect(judge(move, read({ at: null, lock: X, state }), 300)).toEqual({
				clear: "link-loss",
			});
			// An attempt the kernel refused: the old entry is still there.
			expect(judge(move, read({ at: O, lock: X, state }), 300)).toEqual({
				clear: "link-loss",
			});
		}
	});

	test("that lands elsewhere on a new association is undone", () => {
		expect(judge(move, read({ at: Y, t: 1_500, lock: X }), 200)).toEqual({
			clear: "off-target",
		});
		expect(judge(move, read({ at: Y, lock: X }), 200)).toEqual({
			clear: "off-target",
		});
		// Back on the origin, but on a new association.
		expect(judge(move, read({ at: O, t: 1_500, lock: X }), 200)).toEqual({
			clear: "off-target",
		});
	});
});

describe("a lock", () => {
	test("is over when the radio is settled on it, on any association", () => {
		expect(judge(lock, read({ at: O, lock: O }), 0)).toEqual({
			end: "settled",
			at: O,
		});
		expect(judge(lock, read({ at: O, t: 1_500, lock: O }), 0)).toEqual({
			end: "settled",
			at: O,
		});
	});

	test("on a radio that roamed before the commit is undone", () => {
		expect(judge(lock, read({ at: X, t: 1_500, lock: O }), 0)).toEqual({
			clear: "off-target",
		});
	});
});

describe("a clear", () => {
	test("is over when the radio is settled without a lock, anywhere", () => {
		expect(judge(clear, read({ at: Y, t: 1_500, lock: null }), 0)).toEqual({
			end: "cleared",
			at: Y,
		});
	});

	test("waits through a link loss and an attempt, and is never repeated", () => {
		for (const state of ["disconnected", "scanning", "authenticating"])
			expect(
				judge(clear, read({ at: null, lock: null, state }), 9_000),
			).toEqual({ wait: true });
	});
});

describe("a recovery that only watches", () => {
	test("is over at the first settled read with the lock it had", () => {
		expect(judge(recovery, read({ at: Y, t: 5, lock: Y }), 0)).toEqual({
			end: "rejoined",
			at: Y,
		});
		expect(judge(recovery, read({ at: X, t: 5, lock: Y }), 0)).toEqual({
			end: "rejoined",
			at: X,
		});
	});

	test("never asks for a clear", () => {
		for (const s of [
			read({ at: null, lock: Y, state: "disconnected" }),
			read({ at: O, lock: Y, state: "scanning" }),
		])
			expect(judge(recovery, s, 90_000)).toEqual({ wait: true });
	});

	test("a changed version is another writer; with a mismatch in the same read, a mismatch", () => {
		expect(judge(recovery, read({ at: X, lock: X, v: 21n }), 0)).toEqual({
			end: "taken-over",
		});
		expect(
			judge(recovery, read({ at: X, lock: X, back: null, v: 21n }), 0),
		).toEqual({ end: "lock-mismatch" });
	});
});

describe("what another writer did", () => {
	test("another version in either read ends the operation, wherever the radio is", () => {
		for (const op of [move, lock, clear]) {
			expect(judge(op, read({ at: O, lock: Y, v: 21n }), 5_000)).toEqual({
				end: "taken-over",
			});
			expect(
				judge(op, read({ at: O, lock: op.lock, a2: applied(Y, 21n) }), 5_000),
			).toEqual({ end: "taken-over" });
			// Also on a lost link, and when the client refused that write.
			expect(
				judge(
					op,
					read({ at: null, lock: Y, v: 21n, state: "disconnected" }),
					0,
				),
			).toEqual({ end: "taken-over" });
			expect(
				judge(op, read({ at: O, lock: Y, back: null, v: 21n }), 0),
			).toEqual({ end: "taken-over" });
		}
	});

	test("a lock the client does not hold ends the operation and writes nothing", () => {
		expect(judge(move, read({ at: O, lock: X, back: null }), 5_000)).toEqual({
			end: "lock-mismatch",
		});
		expect(judge(clear, read({ at: O, lock: null, back: X }), 5_000)).toEqual({
			end: "lock-mismatch",
		});
		// Also on a lost link.
		expect(
			judge(
				move,
				read({ at: null, lock: X, back: null, state: "disconnected" }),
				0,
			),
		).toEqual({ end: "lock-mismatch" });
	});

	test("the same BSSID written again by somebody else is theirs too", () => {
		expect(judge(move, read({ at: O, lock: X, v: 21n }), 0)).toEqual({
			end: "taken-over",
		});
	});

	test("another activation in either read ends it", () => {
		expect(
			judge(move, read({ at: O, lock: X, a2: applied(X, V, "/ac/2") }), 5_000),
		).toEqual({ end: "teardown" });
		for (const op of [move, lock, clear, recovery])
			expect(
				judge(op, read({ at: X, lock: X, v: 21n, conn: "/ac/2" }), 0),
			).toEqual({ end: "teardown" });
	});
});

describe("when a move must be looked at again", () => {
	test("at the cancel time if that comes before the next regular read", () => {
		expect(waitsFor(move, 0)).toBe(250);
		expect(waitsFor(move, 900)).toBe(100);
		expect(waitsFor(move, 1_500)).toBe(250);
		expect(waitsFor(lock, 900)).toBe(250);
	});
});

describe("what a lost link opens", () => {
	const lost = read({ at: null, lock: X, state: "disconnected" });
	test("a clear of an owned lock, a watch of anything else, nothing when mismatched", () => {
		expect(openedBy(lost, { owned: true, closed: false })).toBe("clear");
		expect(openedBy(lost, { owned: false, closed: false })).toBe("recovery");
		expect(openedBy(lost, { owned: true, closed: true })).toBeNull();
		expect(
			openedBy(read({ at: null, lock: X, back: null, state: "scanning" }), {
				owned: true,
				closed: false,
			}),
		).toBeNull();
	});

	test("nothing when the connection changed under the read", () => {
		for (const a2 of [applied(X, 21n), applied(X, V, "/ac/2")])
			expect(
				openedBy(read({ at: null, lock: X, state: "disconnected", a2 }), {
					owned: true,
					closed: false,
				}),
			).toBeNull();
	});

	test("nothing while connected or in an attempt", () => {
		for (const state of ["completed", "authenticating", "group_handshake"])
			expect(
				openedBy(read({ at: O, lock: X, state }), {
					owned: true,
					closed: false,
				}),
			).toBeNull();
	});
});
