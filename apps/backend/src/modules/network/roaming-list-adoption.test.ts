/**
 * WHICH LINK LIST THE SENDER WORKS WITH, as far as this process can tell.
 * The session's side (what it reports, and when) is in
 * `tests/roaming-list-adoption-session.test.ts`.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import {
	beginListSession,
	endListSession,
	type ListRow,
	listAdoption,
	listSequence,
	noteListAdopted,
	noteListDelivered,
	noteListLanded,
	noteListQueued,
	resetListAdoptionForTest,
} from "./roaming-list-adoption.ts";

const A: ListRow = { iface: "wlan0", ip: "192.168.178.31" };
const B: ListRow = { iface: "wlan1", ip: "192.168.178.32" };
const M: ListRow = { iface: "wwan0", ip: "10.64.12.7" };
const GEN = 7;

let clock = 1_000;
const report = (rows: readonly (ListRow | { ip: string })[], at = clock) => ({
	sampledMs: at,
	links: rows.map((r) => ({
		...("iface" in r ? { iface: r.iface } : {}),
		ip: r.ip,
	})),
});
const begin = (checked: boolean, rows: readonly ListRow[] = [A, B]) =>
	beginListSession(GEN, { checked, rows });
const adopted = (rows: readonly ListRow[] | undefined, at = clock) =>
	listAdoption(rows === undefined ? undefined : report(rows, at));

beforeEach(() => {
	clock = 1_000;
	resetListAdoptionForTest(() => clock);
});

describe("the list a session starts with", () => {
	for (const checked of [true, false]) {
		test(`needs a later report of exactly its links (checked: ${checked})`, () => {
			begin(checked);
			expect(adopted([A, B], 1_000)).toEqual({
				adoptedMs: null,
				pending: true,
			});
			clock = 1_200;
			expect(adopted([A, B], 1_100)).toEqual({
				adoptedMs: 1_000,
				pending: false,
			});
		});
	}

	test("no session, no report, no list: nothing is adopted", () => {
		expect(adopted([A, B])).toEqual({ adoptedMs: null, pending: true });
		begin(true);
		clock = 1_200;
		expect(adopted(undefined)).toEqual({ adoptedMs: null, pending: true });
		beginListSession(GEN, { checked: true, rows: undefined });
		clock = 1_400;
		expect(adopted([A, B])).toEqual({ adoptedMs: null, pending: true });
	});

	test("a link more, a link less, another address, a link without a name", () => {
		begin(false);
		clock = 1_200;
		expect(adopted([A]).pending).toBe(true);
		expect(adopted([A, B, M]).pending).toBe(true);
		expect(adopted([A, { ...B, ip: "192.168.178.99" }]).pending).toBe(true);
		expect(adopted([A, A]).pending).toBe(true);
		expect(adopted([A, B, B]).pending).toBe(true);
		expect(listAdoption(report([A, { ip: B.ip }])).pending).toBe(true);
		expect(adopted([B, A]).pending).toBe(false);
	});

	test("a report that matched once is enough: links may drop out later", () => {
		begin(false);
		clock = 1_200;
		expect(adopted([A, B]).pending).toBe(false);
		clock = 2_200;
		expect(adopted([A])).toEqual({ adoptedMs: 1_000, pending: false });
	});
});

describe("a later list", () => {
	test("checked session: pending until the check saw it adopted", () => {
		begin(true);
		clock = 1_200;
		adopted([A, B]);
		noteListLanded([A, B, M], true);
		const seq = listSequence();
		clock = 1_400;
		// A report alone is no proof where the check runs.
		expect(adopted([A, B, M]).pending).toBe(true);
		noteListDelivered(seq);
		expect(adopted([A, B, M]).pending).toBe(true);
		clock = 1_600;
		noteListAdopted(seq);
		expect(adopted([A, B, M])).toEqual({ adoptedMs: 1_600, pending: false });
	});

	test("a check's result for an older list counts for nothing", () => {
		begin(true);
		noteListLanded([A, B, M], true);
		const older = listSequence();
		noteListLanded([A, B], true);
		noteListAdopted(older);
		clock = 2_000;
		expect(adopted([A, B]).pending).toBe(true);
		noteListAdopted(listSequence());
		expect(adopted([A, B])).toEqual({ adoptedMs: 2_000, pending: false });
	});

	test("restored session: a report sampled after the delivered reload, with exactly its links", () => {
		begin(false);
		noteListLanded([A, M], true);
		const seq = listSequence();
		clock = 1_500;
		expect(adopted([A, M]).pending).toBe(true);
		noteListDelivered(seq);
		// Sampled at the delivery: it may show the list before.
		expect(adopted([A, M], 1_500).pending).toBe(true);
		clock = 1_501;
		expect(adopted([A, M])).toEqual({ adoptedMs: 1_500, pending: false });
	});

	test("restored session: A to B to A does not pass on a report from before the last reload", () => {
		begin(false);
		clock = 1_200;
		expect(adopted([A, B]).pending).toBe(false);
		noteListLanded([A, M], true);
		noteListDelivered(listSequence());
		noteListLanded([A, B], true);
		const back = listSequence();
		clock = 1_400;
		// The sender still shows the first list: the sample says nothing.
		expect(adopted([A, B]).pending).toBe(true);
		clock = 1_800;
		noteListDelivered(back);
		expect(adopted([A, B], 1_400).pending).toBe(true);
		expect(adopted([A, B], 1_800).pending).toBe(true);
		clock = 1_900;
		expect(adopted([A, B])).toEqual({ adoptedMs: 1_800, pending: false });
	});

	test("restored session: a delivery that belonged to an older list counts for nothing", () => {
		begin(false);
		noteListLanded([A, M], true);
		const older = listSequence();
		noteListLanded([A, B], true);
		noteListDelivered(older);
		clock = 2_000;
		expect(adopted([A, B]).pending).toBe(true);
	});

	test("an unchanged list written again changes nothing", () => {
		begin(false);
		clock = 1_200;
		adopted([A, B]);
		noteListLanded([B, A], false);
		expect(adopted([A, B])).toEqual({ adoptedMs: 1_000, pending: false });
		// Other rows are another list, whatever the writer says.
		noteListLanded([A], false);
		expect(adopted([A, B]).pending).toBe(true);
	});

	test("the same rows that owe a reload are another list", () => {
		begin(false);
		clock = 1_200;
		adopted([A, B]);
		noteListLanded([A, B], true);
		expect(adopted([A, B]).pending).toBe(true);
	});

	test("a repeated delivery of an adopted list keeps it adopted", () => {
		begin(false);
		noteListLanded([A, M], true);
		noteListDelivered(listSequence());
		clock = 1_200;
		expect(adopted([A, M]).pending).toBe(false);
		clock = 1_300;
		noteListDelivered(listSequence());
		expect(adopted([A, M], 1_200)).toEqual({
			adoptedMs: 1_000,
			pending: false,
		});
	});
});

describe("pending publications", () => {
	test("a queued refresh is pending until it is done, each on its own", () => {
		begin(false);
		clock = 1_200;
		adopted([A, B]);
		const one = noteListQueued();
		const two = noteListQueued();
		expect(adopted([A, B]).pending).toBe(true);
		one();
		one();
		expect(adopted([A, B]).pending).toBe(true);
		two();
		expect(adopted([A, B]).pending).toBe(false);
	});

	test("the end of the session ends it; another session's end does not", () => {
		begin(false);
		clock = 1_200;
		adopted([A, B]);
		endListSession(GEN + 1);
		expect(adopted([A, B]).pending).toBe(false);
		endListSession(GEN);
		expect(adopted([A, B])).toEqual({ adoptedMs: null, pending: true });
	});

	test("a new session starts with nothing adopted, and no result carries over", () => {
		begin(true);
		noteListLanded([A, M], true);
		const seq = listSequence();
		clock = 5_000;
		beginListSession(GEN + 1, { checked: true, rows: [A, M] });
		noteListAdopted(seq);
		expect(adopted([A, M], 5_000)).toEqual({ adoptedMs: null, pending: true });
	});

	test("an unreadable clock adopts nothing", () => {
		resetListAdoptionForTest(() => undefined);
		begin(false);
		expect(adopted([A, B], 9_000).pending).toBe(true);
		noteListLanded([A], true);
		noteListDelivered(listSequence());
		noteListAdopted(listSequence());
		expect(adopted([A], 9_000).pending).toBe(true);
	});
});
