import { afterEach, expect, it, jest } from "bun:test";
import {
	periodicCheckForSoftwareUpdates,
	resetSoftwareUpdateCheckRunner,
	SKIP_RETRY_DELAY_MS,
	setPeriodicUplinkGateForTest,
	setSoftwareUpdateCheckRunner,
} from "../../modules/system/software-updates.ts";

afterEach(() => {
	resetSoftwareUpdateCheckRunner();
	setPeriodicUplinkGateForTest(null);
	jest.restoreAllMocks();
	jest.useRealTimers();
});

// The uplink gate settles asynchronously before the runner is asked.
async function settleGate() {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

it("still schedules the next check when the current one is skipped", async () => {
	// Like a busy updater, the runner declines without invoking the callback.
	const runner = jest.fn(() => false);
	setSoftwareUpdateCheckRunner(runner);
	setPeriodicUplinkGateForTest(async () => true);
	const [seconds, nanoseconds] = process.hrtime();
	jest.useFakeTimers();
	// Fake timers reset hrtime, but the imported scheduler retains its deadline.
	const clock = jest
		.spyOn(process, "hrtime")
		.mockReturnValue([seconds, nanoseconds]);
	const schedule = jest.spyOn(globalThis, "setTimeout");
	periodicCheckForSoftwareUpdates();
	await settleGate();
	clock.mockReturnValue([seconds + SKIP_RETRY_DELAY_MS / 1000, nanoseconds]);
	jest.advanceTimersByTime(SKIP_RETRY_DELAY_MS);
	await settleGate();

	expect(schedule).toHaveBeenCalledWith(
		expect.any(Function),
		SKIP_RETRY_DELAY_MS,
	);
	expect(runner).toHaveBeenCalledTimes(2);
});
