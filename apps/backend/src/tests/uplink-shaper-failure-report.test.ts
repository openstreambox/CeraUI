import { describe, expect, test } from "bun:test";

import {
	SHAPER_CONFIG,
	SHAPER_FAILURE_POLICY,
	ShaperUnavailableError,
	shaperIntent,
	UplinkShaperFailureReporter,
} from "../modules/network/uplink-shaper/index.ts";

interface LoggedLine {
	readonly level: "warn" | "info";
	readonly message: string;
	readonly meta: Record<string, unknown>;
}

function harness() {
	let now = 0;
	const lines: LoggedLine[] = [];
	const reporter = new UplinkShaperFailureReporter({
		now: () => now,
		logger: {
			warn: (message, meta) => lines.push({ level: "warn", message, meta }),
			info: (message, meta) => lines.push({ level: "info", message, meta }),
		},
	});
	return {
		reporter,
		lines,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const refused = () =>
	new ShaperUnavailableError(
		"tc_apply_failed",
		"CAKE probe failed: Error: Invalid qdisc name: must match existing qdisc.",
	);
const streamingIntent = shaperIntent({
	streaming: true,
	sharedUplinks: [{ identity: "wired", ifname: "eth0", mark: 0x100 }],
});

describe("uplink shaper failure reporting", () => {
	test("an hour of identical failures logs one warn plus at most one reminder per period", () => {
		const { reporter, lines, advance } = harness();
		let attempts = 0;
		const ticks = 3_600_000 / SHAPER_CONFIG.tickMs;
		for (let tick = 0; tick < ticks; tick++) {
			if (reporter.shouldAttempt(streamingIntent)) {
				attempts++;
				reporter.recordFailure(streamingIntent, refused());
			}
			advance(SHAPER_CONFIG.tickMs);
		}

		const warns = lines.filter((line) => line.level === "warn");
		expect(warns[0]?.message).toBe(
			"uplink shaper unavailable; client sharing remains unshaped",
		);
		expect(warns.length).toBeGreaterThanOrEqual(2);
		expect(warns.length).toBeLessThanOrEqual(
			1 + 3_600_000 / SHAPER_FAILURE_POLICY.reminderMs,
		);
		expect(warns.at(-1)?.meta).toMatchObject({
			failures: attempts,
			reason: "tc_apply_failed",
		});
		// Retries back off after repeated identical failures: far fewer than the
		// 720 ticks of the hour, but they never stop.
		expect(attempts).toBeGreaterThanOrEqual(SHAPER_FAILURE_POLICY.backoffAfter);
		expect(attempts).toBeLessThanOrEqual(30);
	});

	test("the first identical failures retry on every tick before backing off", () => {
		const { reporter, advance } = harness();
		const pattern: boolean[] = [];
		for (let tick = 0; tick < 8; tick++) {
			const attempt = reporter.shouldAttempt(streamingIntent);
			pattern.push(attempt);
			if (attempt) reporter.recordFailure(streamingIntent, refused());
			advance(SHAPER_CONFIG.tickMs);
		}
		expect(pattern.slice(0, SHAPER_FAILURE_POLICY.backoffAfter)).toEqual(
			Array.from({ length: SHAPER_FAILURE_POLICY.backoffAfter }, () => true),
		);
		expect(pattern.slice(SHAPER_FAILURE_POLICY.backoffAfter)).toContain(false);
	});

	test("a new intent retries at once and a different failure warns at once", () => {
		const { reporter, lines, advance } = harness();
		for (let tick = 0; tick < 5; tick++) {
			if (reporter.shouldAttempt(streamingIntent))
				reporter.recordFailure(streamingIntent, refused());
			advance(SHAPER_CONFIG.tickMs);
		}
		expect(reporter.shouldAttempt(streamingIntent)).toBe(false);
		const idleIntent = shaperIntent({
			streaming: false,
			sharedUplinks: [{ identity: "wired", ifname: "eth0", mark: 0x100 }],
		});
		expect(reporter.shouldAttempt(idleIntent)).toBe(true);

		const warnsBefore = lines.filter((line) => line.level === "warn").length;
		reporter.recordFailure(
			streamingIntent,
			new ShaperUnavailableError(
				"foreign_qdisc",
				"eth0 owns custom root tbf 1:",
			),
		);
		expect(lines.filter((line) => line.level === "warn")).toHaveLength(
			warnsBefore + 1,
		);
	});

	test("recovery is logged once and resets the backoff", () => {
		const { reporter, lines, advance } = harness();
		for (let tick = 0; tick < 5; tick++) {
			if (reporter.shouldAttempt(streamingIntent))
				reporter.recordFailure(streamingIntent, refused());
			advance(SHAPER_CONFIG.tickMs);
		}
		advance(SHAPER_FAILURE_POLICY.maxBackoffMs);
		expect(reporter.shouldAttempt(streamingIntent)).toBe(true);
		reporter.recordSuccess();
		reporter.recordSuccess();
		expect(lines.filter((line) => line.level === "info")).toEqual([
			{
				level: "info",
				message: "uplink shaper available again",
				meta: { failures: 4 },
			},
		]);
		expect(reporter.shouldAttempt(streamingIntent)).toBe(true);
	});

	test("the intent ignores the adaptive cap and orders uplinks", () => {
		expect(
			shaperIntent({
				streaming: true,
				sharedUplinks: [
					{ identity: "b", ifname: "wwan0", mark: 2 },
					{ identity: "a", ifname: "eth0", mark: 1 },
				],
			}),
		).toBe(
			shaperIntent({
				streaming: true,
				sharedUplinks: [
					{ identity: "a", ifname: "eth0", mark: 1 },
					{ identity: "b", ifname: "wwan0", mark: 2 },
				],
			}),
		);
	});

	test("failures that differ only in the adaptive rate count as the same failure", () => {
		const { reporter, lines, advance } = harness();
		const atRate = (bps: number) =>
			new ShaperUnavailableError(
				"tc_apply_failed",
				`HTB apply failed: Command failed: tc class replace dev eth0 parent ca20: classid ca20:1 htb rate ${bps}bit ceil ${bps}bit`,
			);
		for (let tick = 0; tick < 10; tick++) {
			if (reporter.shouldAttempt(streamingIntent))
				reporter.recordFailure(
					streamingIntent,
					atRate(4_000_000 + tick * 250_000),
				);
			advance(SHAPER_CONFIG.tickMs);
		}
		expect(lines.filter((line) => line.level === "warn")).toHaveLength(1);
	});
});
