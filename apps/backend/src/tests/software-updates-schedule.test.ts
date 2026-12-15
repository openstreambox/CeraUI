/*
 * Regression coverage for the automatic apt-update-check scheduler:
 *
 *   Bug 1 — the first-failures retry used a bare `10` (10ms), hammering apt every
 *           10ms instead of the intended 10 seconds.
 *   Bug 2 — a check skipped while streaming/updating never ran its callback, so
 *           the periodic loop stopped rescheduling and died until backend restart.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { oneHour, oneMinute } from "../helpers/time.ts";
import {
	computeNextCheckDelay,
	RETRY_DELAY_SHORT_MS,
	resetAptReachabilityProbeForTest,
	resetSoftwareUpdateCheckRunner,
	resetSoftwareUpdateSizeRunner,
	type SoftwareUpdateError,
	setAptReachabilityProbeForTest,
	setSoftwareUpdateCheckRunner,
	setSoftwareUpdateSizeRunner,
	triggerManualUpdateCheck,
} from "../modules/system/software-updates.ts";
import { runBackendTestFixture } from "./helpers/run-test-command.ts";

describe("computeNextCheckDelay() — retry backoff", () => {
	const err = new Error("apt-get update failed");

	it("retries after a full 10 SECONDS on the first failures (not 10ms)", () => {
		expect(computeNextCheckDelay(err, 0)).toBe(10_000);
		expect(computeNextCheckDelay(err, 11)).toBe(RETRY_DELAY_SHORT_MS);
		expect(RETRY_DELAY_SHORT_MS).toBe(10_000);
	});

	it("backs off to one minute once failures reach the threshold", () => {
		expect(computeNextCheckDelay(err, 12)).toBe(oneMinute);
		expect(computeNextCheckDelay(err, 99)).toBe(oneMinute);
	});

	it("waits one hour after a successful check (err === null)", () => {
		expect(computeNextCheckDelay(null, 0)).toBe(oneHour);
		expect(computeNextCheckDelay(null, 50)).toBe(oneHour);
	});

	it.each(["repos_unreachable", "captive_portal"] as const)(
		"keeps the failure retry cadence for %s",
		(reason) => {
			expect(computeNextCheckDelay(reason, 0)).toBe(RETRY_DELAY_SHORT_MS);
			expect(computeNextCheckDelay(reason, 12)).toBe(oneMinute);
		},
	);
});

describe("periodicCheckForSoftwareUpdates() — reschedule after a skip", () => {
	it("still schedules the next check when the current one is skipped", async () => {
		const { code, stderr } = await runBackendTestFixture(
			new URL(
				"./fixtures/software-updates-periodic-schedule.ts",
				import.meta.url,
			),
		);
		expect(code, stderr).toBe(0);
	});
});

/*
 * Bug 3 — a nonfatal `apt-get update` (stderr present: benign duplicate-source
 * warnings, or one repo down while others succeed) classified as an error (err_
 * !== null) and the callback gated discovery on `err_ === null`, so
 * getSoftwareUpdateSize never ran and `available_updates` was never broadcast.
 * The manual "check for updates" then span its 30s FE fallback and showed nothing,
 * even though `dist-upgrade --assume-no` would have reported the real state.
 * apt-get update is a best-effort refresh: discovery must run regardless.
 */
describe("triggerManualUpdateCheck() — discovery survives an apt-get update failure", () => {
	afterEach(() => {
		resetSoftwareUpdateCheckRunner();
		resetSoftwareUpdateSizeRunner();
		resetAptReachabilityProbeForTest();
	});

	function captureManualCheck() {
		setAptReachabilityProbeForTest(async () => ({
			ipv4: "ok",
			ipv6: "ok",
			used: "any",
			verdict: "any",
			detail: [],
		}));
		let discoveryRuns = 0;
		setSoftwareUpdateSizeRunner(async () => {
			discoveryRuns++;
			return null;
		});
		let callback:
			| ((err: SoftwareUpdateError, failures: number) => unknown)
			| undefined;
		setSoftwareUpdateCheckRunner((cb) => {
			callback = cb;
			return true;
		});
		const started = triggerManualUpdateCheck();
		return {
			started,
			runDiscovery: () => discoveryRuns,
			fireAptUpdateResult: (err: SoftwareUpdateError, failures: number) =>
				callback?.(err, failures),
		};
	}

	it("still runs discovery when apt-get update reported a nonfatal failure (err_ !== null)", async () => {
		const check = captureManualCheck();
		expect(check.started).toBe(true);

		// stderr present ⇒ classifyAptUpdateResult returned `true`. Pre-fix this branch
		// skipped discovery entirely; the broadcast never fired.
		await check.fireAptUpdateResult(true, 1);

		expect(check.runDiscovery()).toBe(1);
	});

	it("runs discovery on the clean success path too (err_ === null)", async () => {
		const check = captureManualCheck();
		await check.fireAptUpdateResult(null, 0);
		expect(check.runDiscovery()).toBe(1);
	});
});
