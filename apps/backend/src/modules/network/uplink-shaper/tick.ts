import type { ShaperUpdate } from "./contracts.ts";
import {
	shaperIntent,
	type UplinkShaperFailureReporter,
} from "./failure-report.ts";

export interface ShaperTickDeps {
	/** The next update, or undefined while steering is not ready yet. */
	readonly readUpdate: () => Promise<ShaperUpdate | undefined>;
	readonly update: (update: ShaperUpdate) => Promise<void>;
	readonly failures: Pick<
		UplinkShaperFailureReporter,
		"shouldAttempt" | "recordFailure" | "recordSuccess"
	>;
	/** Republish the state of the last successful application. */
	readonly publishAvailable: () => void;
	readonly publishUnavailable: (error: unknown) => void;
}

/** One shaper tick: read the intent, apply it, and report the outcome. */
export async function runShaperTick(deps: ShaperTickDeps): Promise<void> {
	// Steering read failures are reported (rate-limited) under their own intent.
	let intent = "steering";
	try {
		const update = await deps.readUpdate();
		if (update === undefined) return;
		intent = shaperIntent(update);
		if (!deps.failures.shouldAttempt(intent)) return;
		await deps.update(update);
		// An update that applies nothing new still proves the last tree holds,
		// so a failed steering read in between does not stay published.
		deps.publishAvailable();
		deps.failures.recordSuccess();
	} catch (error) {
		deps.publishUnavailable(error);
		deps.failures.recordFailure(intent, error);
	}
}
