// The stream restoration run that is under way. It lives apart from the run so
// that a start which has to come after it (the Start at boot) can ask without
// importing the run and everything the run imports.

import type { RestorationRunOutcome } from "./stream-restoration.ts";

let inflight: Promise<RestorationRunOutcome> | undefined;

/**
 * The run in flight: resolves once the run has settled and never rejects.
 * `undefined` when none is running.
 */
export function streamRestorationInFlight():
	| Promise<RestorationRunOutcome>
	| undefined {
	return inflight;
}

/** For the run alone: it names itself while it runs and clears that after. */
export function setStreamRestorationInFlight(
	run: Promise<RestorationRunOutcome> | undefined,
): void {
	inflight = run;
}
