import { describe, expect, test } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";
import {
	deadWhileAssociated,
	findReceipt,
	nothingDelivers,
	type PlannedBaseline,
	plannedFence,
	probeFence,
	ReportHistory,
	receiptReportOf,
	rescueFence,
	type SteerReport,
	setupLockFence,
	streamState,
} from "./steer-receipt.ts";

const SESSION = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

type Rate = {
	iface: string;
	inc?: number;
	/** Originals sent, settled and acked per second. */
	sent: number;
	settled?: number;
	acked?: number;
	gate?: "open" | "pulled" | "latched";
	reason?: string;
	gateAge?: number;
	ackAge?: number | null;
};

/** `n` reports one second apart, the last one sampled at `end`. */
function series(n: number, end: number, links: Rate[], session = SESSION) {
	return Array.from({ length: n }, (_, i): SteerReport => {
		const at = end - (n - 1 - i) * 1000;
		return {
			session,
			sampledMs: at,
			links: links.map((l) => ({
				iface: l.iface,
				ip: `192.0.2.${l.iface.length}`,
				incarnation: l.inc ?? 1,
				sent: 1000 + l.sent * i,
				settled: 900 + (l.settled ?? l.sent) * i,
				acked: 900 + (l.acked ?? l.settled ?? l.sent) * i,
				ackAgeMs: l.ackAge === undefined ? 50 : l.ackAge,
				gate: l.gate ?? "open",
				gateReason: l.reason ?? null,
				gateAgeMs: l.gateAge ?? 600_000,
			})),
		};
	});
}

function history(reports: SteerReport[]): ReportHistory {
	const h = new ReportHistory();
	for (const r of reports) h.add(r);
	return h;
}

const END = 500_000;
const CARRY: Rate[] = [
	{ iface: "wlanA", sent: 20 },
	{ iface: "wlanB", sent: 180 },
];

const good = () => series(70, END, CARRY);
const receipt = (
	reports: SteerReport[],
	over: Partial<Parameters<typeof findReceipt>[1]> = {},
) =>
	findReceipt(history(reports), { mover: "wlanA", path: "in-bond", ...over });

describe("the report", () => {
	const raw = (over: Record<string, unknown> = {}) =>
		({
			mode: "enhanced",
			delivery_report: 1,
			sender_session_id: SESSION,
			snapshot_mono_ms: 10,
			snapshot_clock: "monotonic",
			links: [
				{
					ip: "192.0.2.5",
					iface: "wlanA",
					incarnation: 3,
					originals_sent_total: 7,
					originals_acked_total: 5,
					originals_settled_total: 6,
					payload_gate: "pulled",
					payload_gate_reason: "silence",
					payload_gate_age_ms: 4,
				},
			],
			...over,
		}) as unknown as SenderStats;

	test("reads every field, a missing ACK age as null", () => {
		expect(receiptReportOf(raw())).toEqual({
			session: SESSION,
			sampledMs: 10,
			links: [
				{
					iface: "wlanA",
					ip: "192.0.2.5",
					incarnation: 3,
					sent: 7,
					acked: 5,
					settled: 6,
					ackAgeMs: null,
					gate: "pulled",
					gateReason: "silence",
					gateAgeMs: 4,
				},
			],
		});
	});

	test.each([
		["no contract", { delivery_report: undefined }],
		["no session", { sender_session_id: undefined }],
		["no sample time", { snapshot_mono_ms: undefined }],
		["a process clock", { snapshot_clock: "process" }],
		["a link without counters", { links: [{ ip: "192.0.2.5", iface: "a" }] }],
	])("%s: no report", (_name, over) => {
		expect(receiptReportOf(raw(over))).toBeUndefined();
	});

	test("an interface used by two links, or none, is not mapped", () => {
		const r = receiptReportOf(raw());
		const link = r?.links[0];
		if (!r || !link) throw new Error("no report");
		const twice = { ...r, links: [link, { ...link, incarnation: 4 }] };
		const none = { ...r, links: [{ ...link, iface: null }] };
		for (const report of [twice, none])
			expect(
				findReceipt(history([report]), { mover: "wlanA", path: "in-bond" }),
			).toEqual({ ok: false, reason: "mapping" });
	});
});

describe("stream state (G10b)", () => {
	const r = (sampledMs: number) =>
		series(1, sampledMs, CARRY)[0] as SteerReport;
	test("1.5 s old is usable, 1.6 s and the future are not", () => {
		expect(streamState("streaming", r(END), END + 1500)).toBe("streaming");
		expect(streamState("streaming", r(END), END + 1600)).toBe("unavailable");
		expect(streamState("streaming", r(END), END - 1)).toBe("unavailable");
		expect(streamState("streaming", undefined, END)).toBe("unavailable");
		expect(streamState("starting", r(END), END)).toBe("streaming");
		expect(streamState("idle", undefined, END)).toBe("idle");
	});
});

describe("the capacity receipt", () => {
	test("is found, over the shortest window that settles 200", () => {
		const r = receipt(good());
		expect(r).toMatchObject({ ok: true });
		if (!r.ok) return;
		expect(r.baseline).toMatchObject({
			session: SESSION,
			mover: "wlanA",
			stayers: ["wlanB"],
			windowMs: 3000,
			settled: 540,
		});
	});

	test("the window needs 3 s and at most 10 s (G6)", () => {
		expect(receipt(good(), { sinceMs: END - 2000 })).toEqual({
			ok: false,
			reason: "settled",
		});
		// 52 settled/s reach 200 in four seconds; 19/s never do in ten.
		const slow = series(70, END, [
			{ iface: "wlanA", sent: 2 },
			{ iface: "wlanB", sent: 52 },
		]);
		expect(receipt(slow)).toMatchObject({
			ok: true,
			baseline: { windowMs: 4000 },
		});
		const never = series(70, END, [
			{ iface: "wlanA", sent: 1 },
			{ iface: "wlanB", sent: 19 },
		]);
		expect(receipt(never)).toEqual({ ok: false, reason: "settled" });
	});

	test("0.52 Mbit/s with one lost 10-entry ACK still passes at 200 (G6)", () => {
		const reports = series(70, END, [
			{ iface: "wlanA", sent: 5 },
			{ iface: "wlanB", sent: 42 },
		]);
		const last = reports.at(-1);
		const lost = {
			...last,
			links: last?.links.map((l) =>
				l.iface === "wlanB" ? { ...l, acked: l.acked - 10 } : l,
			),
		} as SteerReport;
		expect(receipt([...reports.slice(0, -1), lost])).toMatchObject({
			ok: true,
		});
	});

	test("one session and unchanged incarnations (G5)", () => {
		const reports = good();
		const cut = reports.map((r, i) => (i < 69 ? r : { ...r, session: OTHER }));
		expect(receipt(cut).ok).toBe(false);
		const rebuilt = reports.map((r, i) =>
			i < 68
				? r
				: {
						...r,
						links: r.links.map((l) =>
							l.iface === "wlanB" ? { ...l, incarnation: 2 } : l,
						),
					},
		);
		expect(receipt(rebuilt)).toEqual({ ok: false, reason: "membership" });
	});

	test("a counter that runs backwards gives no receipt", () => {
		const reports = good();
		const back = reports.map((r, i) =>
			i < 69 ? r : { ...r, links: r.links.map((l) => ({ ...l, sent: 0 })) },
		);
		expect(receipt(back)).toEqual({ ok: false, reason: "counters" });
	});

	test("stayers carry 80 % and deliver 95 % (G7)", () => {
		const spread = series(70, END, [
			{ iface: "wlanA", sent: 90 },
			{ iface: "wlanB", sent: 110 },
		]);
		expect(receipt(spread)).toEqual({ ok: false, reason: "share" });
		const lossy = series(70, END, [
			{ iface: "wlanA", sent: 20 },
			{ iface: "wlanB", sent: 180, acked: 160 },
		]);
		expect(receipt(lossy)).toEqual({ ok: false, reason: "delivery" });
	});

	test("every stayer's gate is open through the window (G8)", () => {
		const pulled = series(70, END, [
			{ iface: "wlanA", sent: 20 },
			{ iface: "wlanB", sent: 180, gateAge: 2000 },
		]);
		expect(receipt(pulled)).toEqual({ ok: false, reason: "gate" });
		const shut = series(70, END, [
			{ iface: "wlanA", sent: 20 },
			{ iface: "wlanB", sent: 180, gate: "pulled", reason: "silence" },
		]);
		expect(receipt(shut)).toEqual({ ok: false, reason: "gate" });
		// Shut in the last report only, whatever age it claims.
		const now = good();
		const end = now.at(-1) as SteerReport;
		const closed = {
			...end,
			links: end.links.map((l) => ({ ...l, gate: "pulled" as const })),
		};
		expect(receipt([...now.slice(0, -1), closed])).toEqual({
			ok: false,
			reason: "gate",
		});
	});

	test("the rate is at least half its 60 s median (G9)", () => {
		const reports = good();
		// The last four seconds send a fifth of what came before.
		const dip = reports.map((r, i) => {
			const over = Math.max(0, i - 65);
			const links = r.links.map((l) => {
				const perS = l.iface === "wlanA" ? 20 : 180;
				const cut = Math.round(perS * 0.6) * over;
				return {
					...l,
					sent: l.sent - cut,
					settled: l.settled - cut,
					acked: l.acked - cut,
				};
			});
			return { ...r, links };
		});
		expect(receipt(dip)).toEqual({ ok: false, reason: "rate" });
	});

	test("a minute of history is needed for the median", () => {
		expect(receipt(series(30, END, CARRY))).toEqual({
			ok: false,
			reason: "first-minute",
		});
	});

	test("mark-first: the mover is absent in both, and only then", () => {
		const reports = good();
		const without = series(70, END, [{ iface: "wlanB", sent: 200 }]);
		expect(receipt(without, { path: "mark-first" })).toMatchObject({
			ok: true,
			baseline: { stayers: ["wlanB"] },
		});
		expect(receipt(reports, { path: "mark-first" }).ok).toBe(false);
		expect(receipt(without).ok).toBe(false);
	});
});

const baseline = (over: Partial<PlannedBaseline> = {}): PlannedBaseline => ({
	session: SESSION,
	sampledMs: END,
	windowMs: 3000,
	settled: 540,
	mover: "wlanA",
	stayers: ["wlanB"],
	membership: new Map([
		["wlanA", 1],
		["wlanB", 1],
	]),
	...over,
});
const lists = { adoptedMs: 100_000, pending: false } as const;
const at = (ms: number, links: Rate[] = CARRY, session = SESSION) =>
	series(1, ms, links, session)[0] as SteerReport;

describe("the send fence, planned (G10)", () => {
	const fence = (
		report: SteerReport | undefined,
		now: number,
		over: {
			b?: PlannedBaseline;
			l?: { adoptedMs: number | null; pending: boolean };
		} = {},
	) => plannedFence(over.b ?? baseline(), report, now, over.l ?? lists);

	test("a fresh report of the receipt's bond passes", () => {
		expect(fence(at(END + 1000), END + 1900)).toBeNull();
	});
	test("the stayer's ACK age and the report's age add up to 1 s", () => {
		const old: Rate[] = [
			CARRY[0] as Rate,
			{ iface: "wlanB", sent: 180, ackAge: 600 },
		];
		expect(fence(at(END, old), END + 400)).toBeNull();
		expect(fence(at(END, old), END + 500)).toBe("stayer-stale");
	});
	test("no report, 1.6 s old, another session", () => {
		expect(fence(undefined, END)).toBe("no-report");
		expect(fence(at(END), END + 1600)).toBe("report-stale");
		expect(fence(at(END, CARRY, OTHER), END)).toBe("session");
	});
	test("a link added, gone or rebuilt since the receipt", () => {
		expect(fence(at(END, [...CARRY, { iface: "modem", sent: 1 }]), END)).toBe(
			"membership",
		);
		expect(fence(at(END, [CARRY[1] as Rate]), END)).toBe("membership");
		expect(
			fence(
				at(END, [CARRY[0] as Rate, { iface: "wlanB", sent: 180, inc: 2 }]),
				END,
			),
		).toBe("membership");
	});
	test("a list published after the sample, or still pending", () => {
		expect(fence(at(END), END, { l: { adoptedMs: END, pending: false } })).toBe(
			"list",
		);
		expect(fence(at(END), END, { l: { adoptedMs: 0, pending: true } })).toBe(
			"list",
		);
		expect(
			fence(at(END), END, { l: { adoptedMs: null, pending: false } }),
		).toBe("list");
	});
	test("the stayer's gate closed", () => {
		expect(
			fence(
				at(END, [
					CARRY[0] as Rate,
					{ iface: "wlanB", sent: 1, gate: "latched" },
				]),
				END,
			),
		).toBe("stayer-stale");
	});
});

describe("dead while associated (G16a)", () => {
	const dead = (links: Rate[], now = END) =>
		deadWhileAssociated(history(series(5, END, links)), "wlanA", now);
	test("gate held for silence while another link is fresh", () => {
		for (const [gate, reason] of [
			["pulled", "silence"],
			["latched", "silence pull"],
		] as const)
			expect(
				dead([
					{ iface: "wlanA", sent: 0, gate, reason },
					{ iface: "wlanB", sent: 100 },
				]),
			).not.toBeNull();
	});
	test("ten sent and none acked in 2 s while another link is fresh", () => {
		expect(
			dead([
				{ iface: "wlanA", sent: 5, settled: 0 },
				{ iface: "wlanB", sent: 100 },
			]),
		).not.toBeNull();
		expect(
			dead([
				{ iface: "wlanA", sent: 4, settled: 0 },
				{ iface: "wlanB", sent: 100 },
			]),
		).toBeNull();
	});
	test("one acked original among many sent is not dead", () => {
		expect(
			dead([
				{ iface: "wlanA", sent: 50, settled: 1, gate: "open" },
				{ iface: "wlanB", sent: 100 },
			]),
		).toBeNull();
	});
	test("reports with a hole in them do not show the last 2 s", () => {
		const reports = series(8, END, [
			{ iface: "wlanA", sent: 50, settled: 0 },
			{ iface: "wlanB", sent: 100 },
		]);
		const holed = [reports[0], reports[7]] as SteerReport[];
		expect(deadWhileAssociated(history(holed), "wlanA", END)).toBeNull();
	});
	test("an older report never replaces a newer one", () => {
		const h = history(series(5, END, CARRY));
		h.add(at(END - 1500));
		expect(h.newest?.sampledMs).toBe(END);
	});
	test("a quiet link, a gate held for another reason, all links dead: no", () => {
		expect(
			dead([
				{ iface: "wlanA", sent: 0 },
				{ iface: "wlanB", sent: 100 },
			]),
		).toBeNull();
		expect(
			dead([
				{ iface: "wlanA", sent: 0, gate: "pulled", reason: "unproven sends" },
				{ iface: "wlanB", sent: 100 },
			]),
		).toBeNull();
		expect(
			dead([
				{ iface: "wlanA", sent: 0, gate: "latched", reason: "proof pull" },
				{ iface: "wlanB", sent: 100 },
			]),
		).toBeNull();
		expect(
			dead([
				{ iface: "wlanA", sent: 50, settled: 0 },
				{ iface: "wlanB", sent: 50, settled: 0, ackAge: 5000 },
			]),
		).toBeNull();
	});
	test("a new incarnation inside the 2 s proves nothing", () => {
		const reports = series(5, END, [
			{ iface: "wlanA", sent: 50, settled: 0 },
			{ iface: "wlanB", sent: 100 },
		]).map((r, i) =>
			i < 4
				? r
				: {
						...r,
						links: r.links.map((l) =>
							l.iface === "wlanA" ? { ...l, incarnation: 9 } : l,
						),
					},
		);
		expect(deadWhileAssociated(history(reports), "wlanA", END)).toBeNull();
	});
});

describe("the send fence, rescue and probe (G10a)", () => {
	const deadA: Rate[] = [
		{ iface: "wlanA", sent: 50, settled: 0 },
		{ iface: "wlanB", sent: 100 },
	];
	const trigger = () => {
		const t = deadWhileAssociated(history(series(5, END, deadA)), "wlanA", END);
		if (!t) throw new Error("not dead");
		return t;
	};
	test("the mover still dead in the same report and another link fresh", () => {
		const h = history(series(6, END + 1000, deadA));
		expect(rescueFence(trigger(), h, END + 1000, lists)).toBeNull();
	});
	test("the dead link recovered before O3", () => {
		const h = history([
			...series(5, END, deadA),
			at(END + 1000, [
				{ iface: "wlanA", sent: 0, gate: "open" },
				{ iface: "wlanB", sent: 100 },
			]),
		]);
		// Counters jumped back: not the same counting; not proven dead.
		expect(rescueFence(trigger(), h, END + 1000, lists)).not.toBeNull();
	});
	test("the sender restarted between trigger and O3", () => {
		const h = history(series(6, END + 1000, deadA, OTHER));
		expect(rescueFence(trigger(), h, END + 1000, lists)).toBe("session");
	});
	test("a rescue's setup lock needs a link other than both radios", () => {
		const two = history(series(6, END + 1000, deadA));
		expect(setupLockFence(trigger(), "wlanB", two, END + 1000, lists)).toBe(
			"no-other-link",
		);
		const withModem = [...deadA, { iface: "modem", sent: 40 }];
		const t = deadWhileAssociated(
			history(series(5, END, withModem)),
			"wlanA",
			END,
		);
		if (!t) throw new Error("not dead");
		const later = history(series(6, END + 1000, withModem));
		expect(setupLockFence(t, "wlanB", later, END + 1000, lists)).toBeNull();
		expect(
			setupLockFence(t, "wlanB", later, END + 1000, {
				...lists,
				pending: true,
			}),
		).toBe("list");
	});

	const none: Rate[] = [
		{ iface: "wlanA", sent: 10, settled: 0, ackAge: 4000 },
		{ iface: "wlanB", sent: 10, settled: 0, ackAge: 4000 },
	];
	test("nothing delivers: 30 sent and none acked on any link in 3 s (G18)", () => {
		expect(nothingDelivers(history(series(5, END, none)), END)).not.toBeNull();
		const few = none.map((l) => ({ ...l, sent: 4 }));
		expect(nothingDelivers(history(series(5, END, few)), END)).toBeNull();
		const one = [none[0] as Rate, { iface: "wlanB", sent: 10 }];
		expect(nothingDelivers(history(series(5, END, one)), END)).toBeNull();
		expect(nothingDelivers(history(series(3, END, none)), END)).toBeNull();
		// A link came or went inside the window: its counts are unknown.
		const wide = series(5, END, none).map((r, i) =>
			i < 4 ? { ...r, links: [...r.links, { ...r.links[0], iface: "m" }] } : r,
		) as SteerReport[];
		expect(nothingDelivers(history(wide), END)).toBeNull();
	});
	test("one link acks during the probe's wait", () => {
		const t = nothingDelivers(history(series(5, END, none)), END);
		if (!t) throw new Error("no outage");
		const next = (links: Rate[]) =>
			history([...series(5, END, none), ...series(1, END + 1000, links)]);
		const grew = none.map((l) => ({ ...l, sent: 10, ackAge: 5000 }));
		const h = history(series(6, END + 1000, grew));
		expect(probeFence(t, h, END + 1000, lists)).toBeNull();
		expect(probeFence(t, h, END + 1000, { ...lists, pending: true })).toBe(
			"list",
		);
		const acked = grew.map((l, i) => ({ ...l, ackAge: i ? 20 : 5000 }));
		expect(
			probeFence(t, history(series(6, END + 1000, acked)), END + 1000, lists),
		).toBe("outage-over");
		// The originals stopped: nothing more was tried.
		expect(probeFence(t, next(none), END + 1000, lists)).toBe("outage-over");
	});
});
