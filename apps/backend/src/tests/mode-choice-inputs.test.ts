import { describe, expect, test } from "bun:test";
import type { ModeTrialRecord, RadioHealth } from "@ceraui/rpc/schemas";
import {
	bondInputsOf,
	boxOutSecondsOf,
	MODE_INPUT_FRESH_MS,
	type ModeTrialSnapshot,
	modeTrialInputs,
	radioHintOf,
	servingLayerOf,
	trialAgesOf,
} from "../modules/modems/mode-choice-inputs";
import { emptyRadio } from "../modules/modems/radio-health";
import type { LinkTelemetryEntry } from "../modules/streaming/link-telemetry-rows";

const NOW = 10_000_000;

function radio(
	layer: string | null,
	options: { source?: string; at?: number; sinr?: number; tx?: number } = {},
): RadioHealth {
	const at = options.at ?? NOW;
	const r = emptyRadio(at);
	r.layer = {
		value: layer,
		source: options.source ?? "QENG servingcell",
		unit: "",
		technology: "serving",
		capturedAt: at,
	};
	if (options.sinr !== undefined)
		r.metrics["nr.sinr"] = {
			value: options.sinr,
			source: "QENG servingcell",
			unit: "dB",
			technology: "nr",
			capturedAt: at,
		};
	if (options.tx !== undefined)
		r.metrics.lteTxPower = {
			value: options.tx,
			source: "QMI NAS tx-rx-info",
			unit: "dBm",
			technology: "lte",
			capturedAt: at,
		};
	return r;
}

function row(
	iface: string,
	patch: Partial<LinkTelemetryEntry> = {},
): LinkTelemetryEntry {
	return {
		conn_id: iface,
		iface,
		rtt_ms: 80,
		nak_count: 0,
		weight_percent: 50,
		bitrate_bps: 1_000_000,
		carrying: true,
		stale: false,
		...patch,
	};
}

function switched(at: number, linkOut: number | null = 55): ModeTrialRecord {
	return {
		at,
		source: "manual",
		current: "auto",
		target: "lte-only",
		beforeBucket: null,
		afterBucket: null,
		beforeDeliveredUpload: null,
		afterDeliveredUpload: null,
		outcome: "applied",
		reasons: [],
		estimatedLinkOutSeconds: linkOut,
	};
}

describe("serving layer", () => {
	test("read from the modem's serving-cell report", () => {
		expect(servingLayerOf(radio("LTE"), NOW)).toBe("lte");
		expect(servingLayerOf(radio("LTE + NR (NSA)"), NOW)).toBe("nsa");
		expect(servingLayerOf(radio("NR (NSA; anchor unavailable)"), NOW)).toBe(
			"nsa",
		);
		expect(servingLayerOf(radio("NR (SA)"), NOW)).toBe("sa");
	});
	test("unknown when absent, stale, from the future or from another source", () => {
		expect(servingLayerOf(undefined, NOW)).toBeUndefined();
		expect(servingLayerOf(radio(null), NOW)).toBeUndefined();
		expect(
			servingLayerOf(radio("LTE", { at: NOW - MODE_INPUT_FRESH_MS - 1 }), NOW),
		).toBeUndefined();
		expect(servingLayerOf(radio("LTE", { at: NOW + 1 }), NOW)).toBeUndefined();
		// ModemManager's cell technology cannot tell NSA from LTE.
		expect(
			servingLayerOf(radio("lte", { source: "ModemManager" }), NOW),
		).toBeUndefined();
	});
});

describe("passive hint", () => {
	test("fresh NR SINR below 0 dB or LTE transmit power from 20 dBm", () => {
		expect(radioHintOf(radio("LTE", { sinr: -3 }), NOW)).toBe(
			"negative-nr-sinr",
		);
		expect(radioHintOf(radio("LTE", { tx: 21 }), NOW)).toBe("high-tx-power");
		expect(radioHintOf(radio("LTE", { sinr: 4, tx: 12 }), NOW)).toBeUndefined();
	});
	test("stale readings give no hint", () => {
		const at = NOW - MODE_INPUT_FRESH_MS - 1;
		expect(radioHintOf(radio("LTE", { tx: 23, at }), NOW)).toBeUndefined();
	});
});

describe("budgets from the stored history", () => {
	test("this modem's switches give its trial ages in seconds", () => {
		const evaluator: ModeTrialRecord = {
			...switched(NOW - 5_000),
			source: "evaluator",
			outcome: "would-try",
		};
		expect(
			trialAgesOf([switched(NOW - 120_000), evaluator, switched(NOW + 1)], NOW),
		).toEqual([120]);
	});
	test("link-out in the last hour across the box, 55 s when unknown", () => {
		expect(
			boxOutSecondsOf(
				[
					switched(NOW - 10_000, 30),
					switched(NOW - 20_000, null),
					switched(NOW - 3_600_000, 55),
				],
				NOW,
			),
		).toBe(85);
	});
});

describe("other links from the sender", () => {
	test("each other device is a link; acknowledged only while carrying", () => {
		expect(
			bondInputsOf(
				[
					row("wwan0", { bitrate_bps: 2_000_000 }),
					row("wwan1", { bitrate_bps: 3_000_000 }),
					row("wlan0", { carrying: false, bitrate_bps: 0 }),
				],
				"wwan0",
			),
		).toEqual({
			candidateShare: 2_000_000,
			others: [
				{ ready: true, acked: true, load: 3_000_000 },
				{ ready: true, acked: false, load: 0 },
			],
		});
	});
	test("a translator's rows count for its modem", () => {
		expect(
			bondInputsOf(
				[
					row("wwan0", { bitrate_bps: 1_000_000 }),
					row("clat0", { device_iface: "wwan0", bitrate_bps: 500_000 }),
					row("wwan1", { carrying: undefined }),
				],
				"wwan0",
			),
		).toEqual({
			candidateShare: 1_500_000,
			others: [{ ready: true, acked: false, load: 1_000_000 }],
		});
	});
	test("no fresh telemetry or a missing bitrate leaves the value unknown", () => {
		expect(bondInputsOf(undefined, "wwan0")).toEqual({});
		expect(
			bondInputsOf([row("wwan0"), row("wwan1", { stale: true })], "wwan0"),
		).toEqual({});
		expect(
			bondInputsOf(
				[row("wwan0", { bitrate_bps: undefined }), row("wwan1")],
				"wwan0",
			),
		).toEqual({ others: [{ ready: true, acked: true, load: 1_000_000 }] });
	});
});

describe("the whole input set", () => {
	const snapshot = (patch: Partial<ModeTrialSnapshot> = {}) =>
		modeTrialInputs({
			now: NOW,
			currentMode: "auto",
			locked: false,
			model: "RM520N-GL",
			ifname: "wwan0",
			streaming: true,
			modeWriteBusy: false,
			radio: radio("LTE + NR (NSA)", { tx: 23 }),
			links: [row("wwan0"), row("wwan1")],
			latencyBudgetMs: 2000,
			history: [],
			boxHistory: [],
			...patch,
		});

	test("a stream is the covered window, with the bond's numbers", () => {
		expect(snapshot()).toEqual({
			now: NOW,
			window: "covered",
			currentMode: "auto",
			locked: false,
			capable: true,
			otherAction: false,
			trialAges: [],
			boxOutSeconds: 0,
			hint: "high-tx-power",
			servingLayer: "nsa",
			candidateShare: 1_000_000,
			others: [{ ready: true, acked: true, load: 1_000_000 }],
			latencyBudget: 2000,
		});
	});
	test("without a stream the window is idle and the bond is not read", () => {
		const inputs = snapshot({ streaming: false });
		expect(inputs.window).toBe("idle");
		expect(inputs.others).toBeUndefined();
		expect(inputs.candidateShare).toBeUndefined();
		expect(inputs.latencyBudget).toBeUndefined();
	});
	test("inputs without a source stay unset, never guessed", () => {
		const inputs = snapshot();
		for (const key of [
			"privacy",
			"brb",
			"countdown",
			"hold",
			"recovery",
			"handover",
			"viewerAffected",
			"littleToGain",
			"dataAvailable",
			"handoverAge",
			"publicAge",
			"endIn",
			"movingKmh",
			"changesPerMinute",
			"bucketStableSeconds",
			"bucket",
			"memory",
			"streamAge",
			"streamTrialAges",
			"steadySeconds",
		] as const)
			expect(inputs[key]).toBeUndefined();
	});
	test("a nonpositive latency budget is not passed on", () => {
		expect(snapshot({ latencyBudgetMs: 0 }).latencyBudget).toBeUndefined();
		expect(
			snapshot({ latencyBudgetMs: undefined }).latencyBudget,
		).toBeUndefined();
	});
	test("an unknown model is not capable", () => {
		expect(snapshot({ model: undefined }).capable).toBe(false);
	});
});
