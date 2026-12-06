/**
 * WHAT THE SENDER'S LINK REPORT MAY BE READ AS.
 *
 * The carrier rule lets a radio without its access point leave the bond on
 * this record's word, so each answer other than `registered` has a case here,
 * and so does the age at which a report stops being evidence.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { SenderStats } from "@ceraui/srtla-send/control";

import {
	resetBondRowAgesForTest,
	setBondRowClockForTest,
} from "./bond-row-age.ts";
import {
	noteSenderLinkReport,
	resetSenderLinkReport,
	SENDER_LINK_REPORT_FRESH_MS,
	type SenderLinkReport,
	type SenderLinkState,
	senderLinkReport,
	senderLinkVerdict,
} from "./sender-link-report.ts";

const SPARE = { iface: "wlan1", ip: "192.0.2.32" };

const link = (over: Partial<SenderLinkState> = {}): SenderLinkState => ({
	...SPARE,
	connected: true,
	timedOut: false,
	stallGated: false,
	...over,
});

const report = (
	links: readonly SenderLinkState[],
	receivedAt = 10_000,
): SenderLinkReport => ({ receivedAt, links });

beforeEach(() => {
	resetSenderLinkReport();
	resetBondRowAgesForTest();
});

afterEach(() => {
	resetSenderLinkReport();
	resetBondRowAgesForTest();
});

describe("what a fresh report says about one list entry", () => {
	test("a connected link that is neither timed out nor stall-gated is registered", () => {
		expect(senderLinkVerdict(SPARE, report([link()]), 10_000)).toBe(
			"registered",
		);
	});

	test("a link still registering is not registered", () => {
		expect(
			senderLinkVerdict(SPARE, report([link({ connected: false })]), 10_000),
		).toBe("not-registered");
	});

	test("a link the sender heard nothing on within its timeout is timed out", () => {
		expect(
			senderLinkVerdict(SPARE, report([link({ timedOut: true })]), 10_000),
		).toBe("timed-out");
	});

	test("a link the stall latch holds out is stall-gated", () => {
		expect(
			senderLinkVerdict(SPARE, report([link({ stallGated: true })]), 10_000),
		).toBe("stall-gated");
	});

	test.each(["pulled", "latched"] as const)(
		"a link whose payload gate is %s is payload-gated, whatever its stall flag says",
		(payloadGate) => {
			expect(
				senderLinkVerdict(SPARE, report([link({ payloadGate })]), 10_000),
			).toBe("payload-gated");
		},
	);

	test("an open payload gate, or a sender without one, leaves the link registered", () => {
		expect(
			senderLinkVerdict(SPARE, report([link({ payloadGate: "open" })]), 10_000),
		).toBe("registered");
		expect(
			senderLinkVerdict(
				SPARE,
				report([link({ payloadGate: undefined })]),
				10_000,
			),
		).toBe("registered");
	});

	test("a sender that does not report the stall flag leaves it unknown", () => {
		expect(
			senderLinkVerdict(
				SPARE,
				report([link({ stallGated: undefined })]),
				10_000,
			),
		).toBe("stall-state-unknown");
	});
});

describe("how old a report may be", () => {
	test("no report is no evidence", () => {
		expect(senderLinkVerdict(SPARE, undefined, 10_000)).toBe(
			"no-sender-report",
		);
	});

	test("a report counts up to the bound and not one millisecond longer", () => {
		const held = report([link()], 10_000);
		expect(
			senderLinkVerdict(SPARE, held, 10_000 + SENDER_LINK_REPORT_FRESH_MS),
		).toBe("registered");
		expect(
			senderLinkVerdict(SPARE, held, 10_000 + SENDER_LINK_REPORT_FRESH_MS + 1),
		).toBe("stale-sender-report");
	});

	test("the bound is 2.5 s: one missed push of a once-a-second report", () => {
		expect(SENDER_LINK_REPORT_FRESH_MS).toBe(2_500);
	});

	test("a receipt from the future is not trusted", () => {
		expect(senderLinkVerdict(SPARE, report([link()], 10_001), 10_000)).toBe(
			"stale-sender-report",
		);
	});

	test("a stale report is unknown even when it shows the link registered", () => {
		expect(senderLinkVerdict(SPARE, report([link()], 0), 60_000)).toBe(
			"stale-sender-report",
		);
	});
});

describe("which report link speaks for an entry", () => {
	test("the interface's other address does not", () => {
		// wlan1 is dual stack: only its IPv4 link is in the report.
		expect(
			senderLinkVerdict(
				{ iface: "wlan1", ip: "2001:db8::32" },
				report([link()]),
				10_000,
			),
		).toBe("not-in-sender-report");
	});

	test("the address the interface had before a new lease does not", () => {
		expect(
			senderLinkVerdict(
				{ iface: "wlan1", ip: "192.0.2.77" },
				report([link()]),
				10_000,
			),
		).toBe("not-in-sender-report");
	});

	test("the same address on another interface does not", () => {
		expect(
			senderLinkVerdict(
				{ iface: "wwan0", ip: SPARE.ip },
				report([link()]),
				10_000,
			),
		).toBe("not-in-sender-report");
	});

	test("the device that held the interface and address before does not", () => {
		const held = report([link({ linkId: "link-a" })]);
		expect(
			senderLinkVerdict({ ...SPARE, linkId: "link-b" }, held, 10_000),
		).toBe("not-in-sender-report");
		expect(
			senderLinkVerdict({ ...SPARE, linkId: "link-a" }, held, 10_000),
		).toBe("registered");
		// A link the sender gives no id does not speak for an entry that has one.
		expect(
			senderLinkVerdict(
				{ ...SPARE, linkId: "link-a" },
				report([link()]),
				10_000,
			),
		).toBe("not-in-sender-report");
	});

	test("two links for one interface and address vouch for nothing, whatever ids they name", () => {
		const both = report([
			link({ linkId: "link-a" }),
			link({ linkId: "link-b", connected: false }),
		]);
		expect(
			senderLinkVerdict({ ...SPARE, linkId: "link-a" }, both, 10_000),
		).toBe("not-in-sender-report");
	});

	test("a link that names no interface does not", () => {
		expect(
			senderLinkVerdict(SPARE, report([link({ iface: undefined })]), 10_000),
		).toBe("not-in-sender-report");
	});

	test("two links for one interface and address vouch for nothing", () => {
		expect(
			senderLinkVerdict(
				SPARE,
				report([link(), link({ connected: false })]),
				10_000,
			),
		).toBe("not-in-sender-report");
	});

	test("each address of a dual-stack interface is judged by its own link", () => {
		const both = report([
			link({ connected: false }),
			link({ ip: "2001:db8::32" }),
		]);
		expect(senderLinkVerdict(SPARE, both, 10_000)).toBe("not-registered");
		expect(
			senderLinkVerdict({ iface: "wlan1", ip: "2001:db8::32" }, both, 10_000),
		).toBe("registered");
	});
});

describe("the record of the last push", () => {
	const push = (links: unknown[]) => ({ links }) as unknown as SenderStats;
	const wire = {
		iface: SPARE.iface,
		ip: SPARE.ip,
		connected: true,
		timed_out: false,
		stall_gated: false,
	};

	test("a push is stamped on the bond's row clock and replaces the last one", () => {
		setBondRowClockForTest(() => 4_000);
		noteSenderLinkReport(push([wire]));
		expect(senderLinkReport()).toEqual({
			receivedAt: 4_000,
			links: [link()],
		});
		setBondRowClockForTest(() => 5_000);
		noteSenderLinkReport(push([{ ...wire, timed_out: true }]));
		expect(senderLinkReport()).toEqual({
			receivedAt: 5_000,
			links: [link({ timedOut: true })],
		});
	});

	test("a push without the stall flag keeps it absent, never false", () => {
		const { stall_gated: _unreported, ...older } = wire;
		noteSenderLinkReport(push([older]));
		expect(senderLinkReport()?.links[0]?.stallGated).toBeUndefined();
	});

	test("a push carries the link id over when the sender reports one", () => {
		noteSenderLinkReport(push([{ ...wire, link_id: "link-a" }]));
		expect(senderLinkReport()?.links[0]?.linkId).toBe("link-a");
		noteSenderLinkReport(push([wire]));
		expect(senderLinkReport()?.links[0]?.linkId).toBeUndefined();
	});

	test("a push carries the payload gate over when the sender reports one", () => {
		noteSenderLinkReport(push([{ ...wire, payload_gate: "latched" }]));
		expect(senderLinkReport()?.links[0]?.payloadGate).toBe("latched");
		noteSenderLinkReport(push([wire]));
		expect(senderLinkReport()?.links[0]?.payloadGate).toBeUndefined();
	});

	test("a tick without link states and a lost source leave no report", () => {
		noteSenderLinkReport(push([wire]));
		noteSenderLinkReport(undefined);
		expect(senderLinkReport()).toBeUndefined();
		noteSenderLinkReport(push([wire]));
		noteSenderLinkReport(null);
		expect(senderLinkReport()).toBeUndefined();
	});
});
