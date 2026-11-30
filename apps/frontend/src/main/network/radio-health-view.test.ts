import type { RadioHealth, RadioMetric } from "@ceraui/rpc/schemas";
import { describe, expect, test } from "vitest";

import {
	bestSignal,
	isObserved,
	plainSource,
	qualityReadings,
	readingLabel,
	readingState,
	rsrqGrade,
	signalReadings,
	sinrGrade,
	transmitPower,
} from "./radio-health-view";

const metric = (
	value: number | string | null,
	unit: string,
	source = "QENG servingcell",
): RadioMetric => ({
	value,
	unit,
	source,
	technology: "lte",
	capturedAt: value === null ? 0 : 1,
});

const radio = (metrics: RadioHealth["metrics"]): RadioHealth => ({
	capturedAt: 1,
	registration: metric("home", "state"),
	layer: metric(null, ""),
	band: metric(null, "band"),
	metrics,
	neighbours: [],
	usb: { available: false, events: [] },
	finding: { kind: "unknown", confidence: "unknown", evidence: [] },
	timeline: [],
});

describe("grades", () => {
	test("SINR: 13 dB and up is good, 0 dB and up fair, below is poor", () => {
		expect(sinrGrade(13)).toBe("good");
		expect(sinrGrade(12.9)).toBe("fair");
		expect(sinrGrade(0)).toBe("fair");
		expect(sinrGrade(-0.1)).toBe("poor");
	});

	test("RSRQ: -10 dB and up is good, -15 dB and up fair, below is poor", () => {
		expect(rsrqGrade(-10)).toBe("good");
		expect(rsrqGrade(-10.5)).toBe("fair");
		expect(rsrqGrade(-15)).toBe("fair");
		expect(rsrqGrade(-15.5)).toBe("poor");
	});
});

describe("quality per layer", () => {
	test("SINR in dB wins over RSRQ", () => {
		expect(
			qualityReadings(
				radio({ "nr.sinr": metric(14, "dB"), "nr.rsrq": metric(-16, "dB") }),
			),
		).toEqual([{ tech: "nr", db: 14, level: "good", key: "nr.sinr" }]);
	});

	test("a raw SINR never gets a word; RSRQ stands in", () => {
		expect(
			qualityReadings(
				radio({ "lte.sinr": metric(17, "raw"), "lte.rsrq": metric(-12, "dB") }),
			),
		).toEqual([{ tech: "lte", db: -12, level: "fair", key: "lte.rsrq" }]);
	});

	test("an NR SNR counts as SINR", () => {
		expect(qualityReadings(radio({ "nr.snr": metric(-3, "dB") }))).toEqual([
			{ tech: "nr", db: -3, level: "poor", key: "nr.snr" },
		]);
	});

	test("generic readings are used only without a layer reading", () => {
		expect(
			qualityReadings(
				radio({ "mm.rsrq": metric(-9, "dB"), sinr: metric(null, "dB") }),
			),
		).toEqual([{ tech: "other", db: -9, level: "good", key: "mm.rsrq" }]);
		expect(
			qualityReadings(
				radio({ "mm.rsrq": metric(-9, "dB"), "lte.rsrq": metric(-14, "dB") }),
			).map((reading) => reading.tech),
		).toEqual(["lte"]);
	});

	test("nothing measured, nothing shown", () => {
		expect(qualityReadings(radio({ rsrq: metric(null, "dB") }))).toEqual([]);
	});
});

describe("signal", () => {
	test("the line's word is the best layer", () => {
		const record = radio({
			"lte.rsrp": metric(-108, "dBm"),
			"nr.rsrp": metric(-95, "dBm"),
		});
		expect(signalReadings(record).map((r) => r.level)).toEqual([
			"poor",
			"fair",
		]);
		expect(bestSignal(record)).toBe("fair");
		expect(bestSignal(radio({ rsrp: metric(null, "dBm") }))).toBeNull();
	});

	test("a generic RSRP stands in only without a layer reading", () => {
		expect(signalReadings(radio({ "mm.rsrp": metric(-80, "dBm") }))).toEqual([
			{ tech: "other", dbm: -80, level: "good" },
		]);
	});

	test("transmit power is LTE's, in dBm, or nothing", () => {
		expect(transmitPower(radio({ lteTxPower: metric(9, "dBm") }))).toBe(9);
		expect(
			transmitPower(radio({ lteTxPower: metric(null, "dBm") })),
		).toBeNull();
	});
});

describe("sources and observation", () => {
	test("a note after the semicolon is not part of the source", () => {
		expect(
			plainSource(
				"interface tx_bytes delta; zero payload is not radio silence",
			),
		).toBe("interface tx_bytes delta");
		expect(plainSource("QENG servingcell")).toBe("QENG servingcell");
	});

	test("a slot nothing reported is the only reading without a row", () => {
		expect(readingState(metric(-90, "dBm"))).toBe("value");
		expect(
			readingState(
				metric(null, "", "QENG servingcell · not available: not-released"),
			),
		).toBe("refused");
		// The read ran and returned nothing: its source and time still count.
		expect(readingState(metric(null, "dBm", "QMI NAS tx-rx-info"))).toBe(
			"attempted",
		);
		expect(readingState(metric(null, "dBm", "not-observed"))).toBe(
			"not-observed",
		);
		expect(
			readingState({
				...metric(null, "dB", "ModemManager"),
				reason: "not-observed",
			}),
		).toBe("not-observed");
		expect(isObserved(metric(null, "dBm", "QMI NAS tx-rx-info"))).toBe(true);
		expect(isObserved(metric(null, "dBm", "not-observed"))).toBe(false);
	});
});

describe("reading names", () => {
	test("a key without a layer names its reported technology", () => {
		expect(readingLabel("mm.rsrp", metric(-97, "dBm"))).toBe("RSRP · LTE");
		expect(
			readingLabel("mm.sinr", { ...metric(12, "dB"), technology: "nr" }),
		).toBe("SINR · 5G");
	});

	test("a layer key or an unreported technology adds nothing", () => {
		expect(readingLabel("lte.rsrp", metric(-97, "dBm"))).toBe("LTE RSRP");
		expect(
			readingLabel("nr.sinr", { ...metric(12, "dB"), technology: "nr" }),
		).toBe("5G SINR");
		expect(readingLabel("lteTxPower", metric(20, "dBm"))).toBe("LTE TX");
		expect(
			readingLabel("unknown.rsrq", {
				...metric(-11, "dB"),
				technology: "unknown",
			}),
		).toBe("RSRQ");
		// A technology outside the schema's set is not printed raw, nor is a
		// name every object inherits.
		for (const technology of ["gsm", "constructor", "__proto__", "toString"])
			expect(
				readingLabel("mm.rsrq", { ...metric(-11, "dB"), technology }),
			).toBe("RSRQ");
	});
});
