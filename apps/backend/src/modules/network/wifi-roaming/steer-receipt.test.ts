import { describe, expect, test } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";
import {
	SILENT_SECONDS,
	silentLink,
} from "../../../tests/helpers/silent-link-07eb56f.ts";
import {
	deadWhileAssociated,
	deliveredAgo,
	findReceipt,
	nothingDelivers,
	type PlannedBaseline,
	plannedFence,
	probeFence,
	ReportHistory,
	receiptReportOf,
	rescueFence,
	rushFence,
	type SteerLink,
	type SteerReport,
	sentOn,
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
	connected?: boolean;
	ip?: string;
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
				ip: l.ip ?? `192.0.2.${l.iface.length}`,
				connected: l.connected ?? true,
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
					connected: true,
					timed_out: false,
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
					connected: true,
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

	test("timed out, or not registered, is not connected", () => {
		for (const [connected, timed_out, up] of [
			[true, false, true],
			[true, true, false],
			[false, false, false],
		] as const) {
			const reply = raw();
			const links = reply.links.map((l) => ({ ...l, connected, timed_out }));
			expect(receiptReportOf({ ...reply, links })?.links[0]?.connected).toBe(
				up,
			);
		}
	});

	test("a link listed twice, or on no interface, is not mapped", () => {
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

describe("what a radio's links carried lately", () => {
	test("counts the last 3 s, both address families, one interface", () => {
		const h = history(series(20, END, CARRY));
		expect(sentOn(h, "wlanA")).toBe(60);
		expect(sentOn(h, "wlanB")).toBe(540);
		expect(sentOn(h, "usb0")).toBe(0);
		const two = history(
			series(20, END, [
				{ iface: "wlanA", sent: 20 },
				{ iface: "wlanA", sent: 5, ip: "2001:db8::1" },
			]),
		);
		expect(sentOn(two, "wlanA")).toBe(75);
	});

	test("without 3 s of reports, or across a rebuilt link, it is 0", () => {
		expect(sentOn(new ReportHistory(), "wlanA")).toBe(0);
		expect(sentOn(history(series(2, END, CARRY)), "wlanA")).toBe(0);
		const rebuilt = series(20, END, CARRY);
		const last = rebuilt.at(-1) as SteerReport;
		rebuilt[19] = {
			...last,
			links: last.links.map((l) => ({ ...l, incarnation: 2 })),
		};
		expect(sentOn(history(rebuilt), "wlanA")).toBe(0);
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

	test("a second that misses a link's count never lowers the median", () => {
		// 31 seconds at 200 a second, then 29 at 80: the median is 200, its half
		// 100. A fast second counted as slow would make it 140, its half 70.
		const base = (change: (l: SteerLink, i: number) => SteerLink[]) =>
			series(61, END, CARRY).map((r, i) => ({
				...r,
				links: r.links.flatMap((l) => {
					const cut = Math.max(0, i - 31) * (l.iface === "wlanA" ? 12 : 108);
					return change(
						{
							...l,
							sent: l.sent - cut,
							settled: l.settled - cut,
							acked: l.acked - cut,
						},
						i,
					);
				}),
			}));
		const refused = { ok: false, reason: "rate" } as const;
		expect(receipt(base((l) => [l]))).toEqual(refused);
		const at = (change: (l: SteerLink, i: number) => SteerLink[]) =>
			receipt(base((l, i) => (l.iface === "wlanB" ? change(l, i) : [l])));
		// Built anew, gone for the first seconds, named only later, reset.
		expect(at((l, i) => [i < 5 ? { ...l, incarnation: 0 } : l])).toEqual(
			refused,
		);
		expect(at((l, i) => (i < 1 ? [] : [l]))).toEqual(refused);
		expect(at((l, i) => [i < 1 ? { ...l, iface: null } : l])).toEqual(refused);
		expect(at((l, i) => [i < 1 ? { ...l, sent: 1e9 } : l])).toEqual(refused);
		// Another link carried its load for five seconds, and went.
		expect(
			at((l, i) => {
				const b = { ...l, sent: l.sent - 180 * Math.min(i, 5) };
				return i < 5 ? [b, { ...l, iface: "wlanC" }] : [b];
			}),
		).toEqual(refused);
		// Two without a name cannot be told apart.
		expect(
			receipt(
				base((l, i) => {
					const m = l.iface === "wlanA" ? { ...l, sent: l.sent + 170 } : l;
					return [i < 2 ? { ...m, iface: null, ip: "192.0.2.5" } : m];
				}),
			),
		).toEqual(refused);
	});

	test("a minute of history is needed for the median", () => {
		expect(receipt(series(30, END, CARRY))).toEqual({
			ok: false,
			reason: "first-minute",
		});
		// Sixty reports span 59 s.
		expect(receipt(series(60, END, CARRY))).toEqual({
			ok: false,
			reason: "first-minute",
		});
		expect(receipt(series(61, END, CARRY)).ok).toBe(true);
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
		["wlanA 192.0.2.5", { iface: "wlanA", incarnation: 1 }],
		["wlanB 192.0.2.5", { iface: "wlanB", incarnation: 1 }],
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
	test("the radio that moves need not deliver", () => {
		const quiet: Rate[] = [
			{ iface: "wlanA", sent: 0, ackAge: 60_000 },
			CARRY[1] as Rate,
		];
		expect(fence(at(END + 1000, quiet), END + 1100)).toBeNull();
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

describe("when a link last delivered, by a report read late", () => {
	const r = at(END, [
		{ iface: "wlanA", sent: 1, ackAge: 700, ip: "192.0.2.5" },
		{ iface: "wlanA", sent: 1, ackAge: 300, ip: "192.0.2.6" },
		{ iface: "wlanB", sent: 1, ackAge: 1_001 },
		{ iface: "usb0", sent: 1, gate: "latched" },
	]);
	test("the newest of its links, and how late the report was read", () => {
		expect(deliveredAgo(r, "wlanA", END)).toBe(300);
		expect(deliveredAgo(r, "wlanA", END + 900)).toBe(1_200);
	});
	test("not when it was old or held back when it was sampled", () => {
		expect(deliveredAgo(r, "wlanB", END)).toBeNull();
		expect(deliveredAgo(r, "usb0", END)).toBeNull();
		expect(deliveredAgo(r, "none", END)).toBeNull();
	});
	test("not from a report that is too old", () => {
		expect(deliveredAgo(r, "wlanA", END + 1_500)).toBe(1_800);
		expect(deliveredAgo(r, "wlanA", END + 1_501)).toBeNull();
		expect(deliveredAgo(undefined, "wlanA", END)).toBeNull();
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
	test("held back for any reason with nothing sent or confirmed for 5 s", () => {
		const held = (
			n: number,
			gateAge: number,
			ackAge: number | null,
			sent = 0,
		) =>
			deadWhileAssociated(
				history(
					series(n, END, [
						{
							iface: "wlanA",
							sent,
							gate: "latched",
							reason: "",
							gateAge,
							ackAge,
						},
						{ iface: "wlanB", sent: 100 },
					]),
				),
				"wlanA",
				END,
			);
		expect(held(7, 6_000, 6_000)).not.toBeNull();
		expect(held(7, 6_000, null)).not.toBeNull();
		expect(held(7, 5_000, 5_000)).not.toBeNull();
		// Held for less than 5 s, confirmed lately, or still sending.
		expect(held(7, 4_000, 6_000)).toBeNull();
		expect(held(7, 6_000, 1_000)).toBeNull();
		expect(held(7, 6_000, 6_000, 1)).toBeNull();
		// Fewer than 5 s of reports say nothing about the last 5 s.
		expect(held(3, 6_000, 6_000)).toBeNull();
		// An open gate with frozen counters is idle, not held back.
		expect(
			dead([
				{ iface: "wlanA", sent: 0, gate: "open", ackAge: 6_000 },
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
	test("read late: the report's own ages count, until the report is too old", () => {
		const links: Rate[] = [
			{ iface: "wlanA", sent: 5, settled: 0 },
			{ iface: "wlanB", sent: 100, ackAge: 200 },
		];
		expect(dead(links, END + 980)).not.toBeNull();
		expect(dead(links, END + 1_500)).not.toBeNull();
		expect(dead(links, END + 1_501)).toBeNull();
		const stale = [
			links[0] as Rate,
			{ iface: "wlanB", sent: 100, ackAge: 1_001 },
		];
		expect(dead(stale)).toBeNull();
	});
	test("the same report at the send: its age counts", () => {
		const h = history(
			series(5, END, [
				{ iface: "wlanA", sent: 5, settled: 0 },
				{ iface: "wlanB", sent: 100, ackAge: 200 },
			]),
		);
		const t = deadWhileAssociated(h, "wlanA", END + 980);
		if (t === null) throw new Error("not dead");
		expect(rescueFence(t, h, END + 800, lists)).toBeNull();
		expect(rescueFence(t, h, END + 801, lists)).toBe("recovered");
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

type Second = Partial<SteerReport["links"][number]> & { iface: string };

/** One report a second; `links(s)` is what the sender lists in second `s`. */
function recorded(
	seconds: number,
	links: (s: number) => Second[],
	from = END,
): SteerReport[] {
	return Array.from({ length: seconds }, (_, s) => ({
		session: SESSION,
		sampledMs: from + s * 1000,
		links: links(s).map((l) => ({
			ip: `192.0.2.${l.iface.length}`,
			incarnation: 1,
			connected: true,
			sent: 100 * s,
			acked: 100 * s,
			settled: 100 * s,
			ackAgeMs: 50,
			gate: "open" as const,
			gateReason: null,
			gateAgeMs: 600_000,
			...l,
		})),
	}));
}

/** Down for the sender, the way it lists a link it cannot register. */
const DOWN = {
	connected: false,
	sent: 0,
	acked: 0,
	settled: 0,
	ackAgeMs: null,
} as const;

/** The seconds in which the radio on `iface` reads dead. */
function deadSeconds(reports: SteerReport[], iface = "wlanA"): number[] {
	const h = new ReportHistory();
	const out: number[] = [];
	for (const r of reports) {
		h.add(r);
		if (deadWhileAssociated(h, iface, r.sampledMs + 100) !== null)
			out.push((r.sampledMs - END) / 1000);
	}
	return out;
}

describe("a link the sender gave up on (G16a)", () => {
	const silent = (s: number): Second => silentLink("wlanA", s);
	const other: Second = { iface: "wlanB" };
	const from1to = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

	test("stays dead without a break while the sender rebuilds its socket", () => {
		expect(
			deadSeconds(recorded(SILENT_SECONDS, (s) => [silent(s), other])),
		).toEqual(from1to(30));
	});
	test("so does one that sent into the void before the sender gave up", () => {
		const reports = recorded(15, (s) => [
			s < 6
				? { iface: "wlanA", sent: 40 + 10 * s, acked: 40, settled: 40 }
				: { iface: "wlanA", ...DOWN, incarnation: s },
			other,
		]);
		expect(deadSeconds(reports)).toEqual(
			Array.from({ length: 13 }, (_, i) => i + 2),
		);
	});
	test("one that just dropped and registers again is not dead", () => {
		const reports = recorded(12, (s) => [
			s === 4 || s === 5
				? { iface: "wlanA", ...DOWN, incarnation: 2 }
				: s < 4
					? { iface: "wlanA" }
					: { iface: "wlanA", incarnation: 3, sent: s, acked: s, settled: s },
			other,
		]);
		expect(deadSeconds(reports)).toEqual([]);
	});
	test("dropped without a held gate first: dead 2 s later", () => {
		const reports = recorded(9, (s) => [
			s < 4 ? { iface: "wlanA" } : { iface: "wlanA", ...DOWN, incarnation: s },
			other,
		]);
		expect(deadSeconds(reports)).toEqual([6, 7, 8]);
	});
	test("back and connected: not dead in that same second", () => {
		const reports = recorded(12, (s) => [
			s < 10
				? silent(s)
				: { iface: "wlanA", incarnation: 30, sent: 3, acked: 3, settled: 3 },
			other,
		]);
		expect(deadSeconds(reports)).toEqual(from1to(9));
	});
	test("that the receiver refuses from the start never worked: no rescue", () => {
		expect(
			deadSeconds(
				recorded(30, (s) => [
					{ iface: "wlanA", ...DOWN, incarnation: 1 + s },
					other,
				]),
			),
		).toEqual([]);
	});
	test("the proof that it worked is this sender session's, on this interface", () => {
		// It worked, and the sender restarted.
		const restarted = [
			...recorded(6, () => [{ iface: "wlanA" }, other]),
			...recorded(
				30,
				(s) => [{ iface: "wlanA", ...DOWN, incarnation: 90 + s }, other],
				END + 6000,
			).map((r) => ({ ...r, session: OTHER })),
		];
		expect(deadSeconds(restarted)).toEqual([]);
		// The other interface worked: proves nothing for this one.
		expect(
			deadSeconds(
				recorded(30, (s) => [
					{ iface: "wlanA", ...DOWN, incarnation: s },
					{ iface: "wlanB" },
					{ iface: "modem" },
				]),
			),
		).toEqual([]);
	});
	test("put back after it was taken out, onto a dead access point: after 10 s", () => {
		const reports = recorded(25, (s) =>
			s < 4
				? [{ iface: "wlanA" }, other]
				: s < 8
					? [other]
					: [{ iface: "wlanA", ...DOWN, incarnation: s }, other],
		);
		expect(deadSeconds(reports)).toEqual([18, 19, 20, 21, 22, 23, 24]);
	});
	test("put back and slow to register: connected before 10 s, never dead", () => {
		const reports = recorded(25, (s) =>
			s < 4
				? [{ iface: "wlanA" }, other]
				: s < 8
					? [other]
					: s < 17
						? [{ iface: "wlanA", ...DOWN, incarnation: s }, other]
						: [{ iface: "wlanA", incarnation: 99 }, other],
		);
		expect(deadSeconds(reports)).toEqual([]);
	});
	test("once connected since it came back, 2 s count again", () => {
		const reports = recorded(18, (s) =>
			s < 4
				? [{ iface: "wlanA" }, other]
				: s < 8
					? [other]
					: s < 11
						? [{ iface: "wlanA", incarnation: 50 }, other]
						: [{ iface: "wlanA", ...DOWN, incarnation: 50 + s }, other],
		);
		expect(deadSeconds(reports)).toEqual([13, 14, 15, 16, 17]);
	});
	test("what a link did under the last sender session does not count", () => {
		const four = "192.0.2.5";
		const six = "2001:db8::5";
		const both = (s: number, up4: boolean, up6: boolean): Second[] => [
			{ iface: "wlanA", ip: four, ...(up4 ? {} : DOWN), incarnation: s },
			{ iface: "wlanA", ip: six, ...(up6 ? {} : DOWN), incarnation: s },
			other,
		];
		const reports = [
			...recorded(4, () => both(1, true, true)),
			...recorded(16, (s) => both(s, s < 3, false), END + 4000).map((r) => ({
				...r,
				session: OTHER,
			})),
		];
		// The second link never registered here: it gets its 10 s.
		expect(deadSeconds(reports)[0]).toBe(14);
	});
	test("a hole in the reports starts the count again", () => {
		const reports = recorded(16, (s) => [
			s < 4 ? { iface: "wlanA" } : { iface: "wlanA", ...DOWN, incarnation: s },
			other,
		]).filter((_, s) => s < 6 || s > 9);
		expect(deadSeconds(reports)).toEqual([12, 13, 14, 15]);
	});
	test("no other link delivers: not this path's fault", () => {
		const reports = recorded(SILENT_SECONDS, (s) => [
			silent(s),
			s < 3 ? other : { ...other, ackAgeMs: 2000 },
		]);
		expect(deadSeconds(reports)).toEqual([1, 2]);
	});
	test("a radio with two links is dead only when both are", () => {
		const four = "192.0.2.5";
		const six = "2001:db8::5";
		const pair = (s: number, sixUp: boolean): Second[] => [
			{ ...silent(s), ip: four },
			sixUp ? { iface: "wlanA", ip: six } : { ...silent(s), ip: six },
			other,
		];
		expect(deadSeconds(recorded(SILENT_SECONDS, (s) => pair(s, true)))).toEqual(
			[],
		);
		expect(
			deadSeconds(recorded(SILENT_SECONDS, (s) => pair(s, false))),
		).toEqual(from1to(30));
		// One link of the radio dead, its other one idle but connected.
		const idle = recorded(SILENT_SECONDS, (s) => [
			{ ...silent(s), ip: four },
			{ iface: "wlanA", ip: six, sent: 5, acked: 5, settled: 5, ackAgeMs: 9e3 },
			other,
		]);
		expect(deadSeconds(idle)).toEqual([]);
	});

	const trigger = (upTo: number) => {
		const h = history(recorded(upTo + 1, (s) => [silent(s), other]));
		const t = deadWhileAssociated(h, "wlanA", END + upTo * 1000 + 100);
		if (t === null) throw new Error("not dead");
		return t;
	};
	const fenceAt = (s: number, reports: SteerReport[], t = trigger(5)) =>
		rescueFence(t, history(reports), END + s * 1000 + 100, lists);
	test("its socket is rebuilt between the trigger and the send: the rescue goes", () => {
		const reports = recorded(7, (s) => [silent(s), other]);
		expect(reports[5]?.links[0]?.incarnation).not.toBe(
			reports[6]?.links[0]?.incarnation,
		);
		expect(fenceAt(6, reports)).toBeNull();
	});
	test("it came back, or left the report: the rescue does not go", () => {
		const back = recorded(7, (s) =>
			s < 6 ? [silent(s), other] : [{ iface: "wlanA", incarnation: 9 }, other],
		);
		expect(fenceAt(6, back)).toBe("recovered");
		const gone = recorded(7, (s) => (s < 6 ? [silent(s), other] : [other]));
		expect(fenceAt(6, gone)).toBe("membership");
	});
	test("another link changed: the rescue does not go", () => {
		const changed = recorded(7, (s) => [
			silent(s),
			s < 6 ? other : { ...other, incarnation: 2 },
		]);
		expect(fenceAt(6, changed)).toBe("membership");
		const added = recorded(7, (s) =>
			s < 6 ? [silent(s), other] : [silent(s), other, { iface: "modem" }],
		);
		expect(fenceAt(6, added)).toBe("membership");
		const swapped = recorded(7, (s) =>
			s < 6
				? [silent(s), other]
				: [silent(s), { ...other, ip: "198.51.100.7" }],
		);
		expect(fenceAt(6, swapped)).toBe("membership");
	});
	test("a planned move is still refused when its mover has a new incarnation", () => {
		const r = receipt(good());
		if (!r.ok) throw new Error(r.reason);
		const next = series(71, END + 1000, CARRY).at(-1) as SteerReport;
		expect(plannedFence(r.baseline, next, END + 1000, lists)).toBeNull();
		const rebuilt = {
			...next,
			links: next.links.map((l) =>
				l.iface === "wlanA" ? { ...l, incarnation: 2 } : l,
			),
		};
		expect(plannedFence(r.baseline, rebuilt, END + 1000, lists)).toBe(
			"membership",
		);
	});
});

describe("a mover that registered again (G7)", () => {
	const mover = (s: number, at: number): Second => ({
		iface: "wlanA",
		incarnation: s < at ? 1 : 2,
		sent: 20 * (s < at ? s : s - at),
		acked: 20 * (s < at ? s : s - at),
		settled: 20 * (s < at ? s : s - at),
	});
	test("is refused as `membership`, which takes no link out, then offered again", () => {
		const reports = recorded(90, (s) => [mover(s, 75), { iface: "wlanB" }]);
		const at = (s: number) =>
			findReceipt(history(reports.slice(0, s + 1)), {
				mover: "wlanA",
				path: "in-bond",
			});
		expect(at(74).ok).toBe(true);
		for (const s of [75, 76, 77])
			expect(at(s)).toEqual({ ok: false, reason: "membership" });
		// The shortest window starts after the change.
		expect(at(78).ok).toBe(true);
	});
});

test("a stayer's gate held at the start of the window is no receipt", () => {
	const reports = good().map((r, i) =>
		i < 68
			? {
					...r,
					links: r.links.map((l) =>
						l.iface === "wlanB" ? { ...l, gate: "pulled" as const } : l,
					),
				}
			: r,
	);
	expect(receipt(reports)).toEqual({ ok: false, reason: "gate" });
});

describe("a radio with two links", () => {
	const two = (over: Partial<Rate> = {}): Rate[] => [
		{ iface: "wlanA", sent: 10, ip: "192.0.2.5" },
		{ iface: "wlanA", sent: 10, ip: "2001:db8::5" },
		{ iface: "wlanB", sent: 180, ip: "192.0.2.6", ...over },
	];
	test("counts as one mover", () => {
		expect(receipt(series(70, END, two()))).toMatchObject({
			ok: true,
			baseline: { stayers: ["wlanB"] },
		});
	});
	test("stays only while each of its links carries", () => {
		const stay = (over: Partial<Rate>): Rate[] => [
			{ iface: "wlanA", sent: 20 },
			{ iface: "wlanB", sent: 90, ip: "192.0.2.6" },
			{ iface: "wlanB", sent: 90, ip: "2001:db8::6", ...over },
		];
		expect(receipt(series(70, END, stay({}))).ok).toBe(true);
		expect(receipt(series(70, END, stay({ gate: "pulled" })))).toEqual({
			ok: false,
			reason: "gate",
		});
		const r = receipt(series(70, END, stay({})));
		if (!r.ok) throw new Error(r.reason);
		const stale = series(71, END + 1000, stay({ ackAge: 1500 }));
		expect(plannedFence(r.baseline, stale.at(-1), END + 1000, lists)).toBe(
			"stayer-stale",
		);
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
	test("a rescue's setup lock needs a link that delivers: the partner, or one besides both radios", () => {
		// The partner carries alone: a lock where it is cannot cut it.
		const two = history(series(6, END + 1000, deadA));
		expect(
			setupLockFence(trigger(), "wlanB", two, END + 1000, lists),
		).toBeNull();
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
		expect(probeFence(t, "wlanA", h, END + 1000, lists)).toBeNull();
		expect(
			probeFence(t, "wlanA", h, END + 1000, { ...lists, pending: true }),
		).toBe("list");
		const acked = grew.map((l, i) => ({ ...l, ackAge: i ? 20 : 5000 }));
		expect(
			probeFence(
				t,
				"wlanA",
				history(series(6, END + 1000, acked)),
				END + 1000,
				lists,
			),
		).toBe("outage-over");
		// The originals stopped: nothing more was tried.
		expect(probeFence(t, "wlanA", next(none), END + 1000, lists)).toBe(
			"outage-over",
		);
	});
	test("the probe's own link may be rebuilt while it waits, no other one", () => {
		const t = nothingDelivers(history(series(5, END, none)), END);
		if (!t) throw new Error("no outage");
		const rebuilt = (iface: string, sent = 12) =>
			history([
				...series(5, END, none),
				...series(6, END + 1000, none)
					.slice(-1)
					.map((r) => ({
						...r,
						links: r.links.map((l) =>
							l.iface === iface
								? { ...l, incarnation: 2, sent, acked: 0, settled: 0 }
								: l,
						),
					})),
			]);
		expect(
			probeFence(t, "wlanA", rebuilt("wlanA"), END + 1000, lists),
		).toBeNull();
		expect(probeFence(t, "wlanA", rebuilt("wlanB"), END + 1000, lists)).toBe(
			"membership",
		);
		// The rebuilt link is the only one that tried.
		const alone = history([
			...series(5, END, none),
			...series(1, END + 1000, none).map((r) => ({
				...r,
				links: r.links.map((l) =>
					l.iface === "wlanA"
						? { ...l, incarnation: 2, sent: 12, acked: 0, settled: 0 }
						: { ...l, sent: t.sent.get("wlanB 192.0.2.5") ?? -1 },
				),
			})),
		]);
		expect(probeFence(t, "wlanA", alone, END + 1000, lists)).toBeNull();
		// What a rebuilt link sent before does not hide that nothing was tried.
		const still = history([
			...series(5, END, none),
			...series(1, END + 1000, none).map((r) => ({
				...r,
				links: r.links.map((l) =>
					l.iface === "wlanA"
						? { ...l, incarnation: 2, sent: 0, acked: 0, settled: 0 }
						: { ...l, sent: t.sent.get("wlanB 192.0.2.5") ?? -1 },
				),
			})),
		]);
		expect(probeFence(t, "wlanA", still, END + 1000, lists)).toBe(
			"outage-over",
		);
	});
});

describe("rush fence", () => {
	const silentLink = { sent: 50, settled: 0, acked: 0, ackAge: null };
	const newest = (links: Rate[]) => series(1, END, links)[0];
	test("only while nothing delivers: a survivor or the mover that carries again keeps it in place", () => {
		const none = [
			{ iface: "wlanA", ...silentLink },
			{ iface: "wlanB", ...silentLink },
		];
		expect(rushFence("wlanA", newest(none), END + 500)).toBeNull();
		const survivor = [
			{ iface: "wlanA", ...silentLink },
			{ iface: "wlanB", sent: 100 },
		];
		expect(rushFence("wlanA", newest(survivor), END + 500)).toBe(
			"survivor-back",
		);
		const mover = [
			{ iface: "wlanA", sent: 100 },
			{ iface: "wlanB", ...silentLink },
		];
		expect(rushFence("wlanA", newest(mover), END + 500)).toBe("mover-carries");
	});
});
