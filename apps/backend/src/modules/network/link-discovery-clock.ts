/*
  The two clocks "still looking" runs on, kept apart from the module that
  publishes so a caller can replace them without loading the status layer.
*/

import os from "node:os";

export const linkDiscoveryClock = {
	/** Seconds since the kernel started. */
	kernelUptimeS: (): number => os.uptime(),
	/** Milliseconds since this process started. */
	processAgeMs: (): number => process.uptime() * 1000,
};
