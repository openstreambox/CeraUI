import {
	acquireOsStageControlLease,
	borrowOsStageControlLease,
	type OsStageControlLease,
} from "./os-stage-control-lease.ts";
import { readOsStageJob } from "./os-stage-job-files.ts";
import {
	isOsStageReady,
	type OsWriterObservation,
	observeOsWriter,
	proveOsWriterQuiescent,
	reconcileOsStageStartup,
} from "./os-stage-startup.ts";

export async function acquireRuntimeOsStageControl(
	acquire?: typeof acquireOsStageControlLease,
): Promise<OsStageControlLease> {
	return (acquire ?? acquireOsStageControlLease)();
}

export async function proveRuntimeOsWriterQuiescent(
	lease?: OsStageControlLease,
): Promise<boolean> {
	if (!lease) return proveOsWriterQuiescent();
	if (!lease.held()) return false;
	if (await readOsStageJob())
		await reconcileOsStageStartup({
			acquireControl: async () => borrowOsStageControlLease(lease),
		});
	return lease.held() && (await isOsStageReady());
}

/**
 * `observeOsWriter` for the runtime. Under the CONTROL lease a leftover job is
 * settled first, as `proveRuntimeOsWriterQuiescent` does; without it a job
 * file simply reads as `live`.
 */
export async function observeRuntimeOsWriter(
	lease?: OsStageControlLease,
): Promise<OsWriterObservation> {
	if (!lease) return observeOsWriter();
	if (!lease.held()) return { kind: "unreadable" };
	try {
		if (await readOsStageJob())
			await reconcileOsStageStartup({
				acquireControl: async () => borrowOsStageControlLease(lease),
			});
	} catch {
		return { kind: "unreadable" };
	}
	const writer = await observeOsWriter();
	return lease.held() ? writer : { kind: "unreadable" };
}
