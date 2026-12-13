import { rename } from "node:fs/promises";
import { logger } from "../../../helpers/logger.ts";
import { buildLinkTelemetry } from "../../streaming/link-telemetry.ts";
import { getStreamLifecycleState } from "../../streaming/stream-lifecycle-status.ts";
import { hasCapability } from "../../system/board-capabilities.ts";
import { applyTrafficControl } from "../uplink-sharing.ts";
import { readDesiredSteeringState } from "../uplink-steering/state-builder.ts";
import { type RootQdisc, UplinkShaperApplier } from "./applier.ts";
import { SHAPER_OWNERSHIP_PATH } from "./contracts.ts";
import { UplinkShaperCoordinator } from "./coordinator.ts";
import { shaperIntent, UplinkShaperFailureReporter } from "./failure-report.ts";
import { readShaperOwnership } from "./ownership-authority.ts";
import { publishShaperAvailable, publishShaperUnavailable } from "./status.ts";
import { readClientBacklog, readRootQdisc } from "./tc-runtime.ts";

const applier = new UplinkShaperApplier({
	readRoot: readRootQdisc,
	runTc: async (argv) => {
		await applyTrafficControl(argv);
	},
	readBacklog: readClientBacklog,
	readRecordedRoots,
	writeRecordedRoots,
});

const failures = new UplinkShaperFailureReporter({
	now: () => performance.now(),
	logger,
});

let enabled = false;
let mode: "idle" | "streaming" = "idle";

const coordinator = new UplinkShaperCoordinator({
	apply: async (request) => {
		const algorithm = await applier.apply(request);
		mode = request.mode;
		publishShaperAvailable(request.mode, algorithm);
	},
	readBacklog: (ifname) => applier.clientBacklog(ifname),
});

export async function initUplinkShaper(): Promise<void> {
	enabled = await hasCapability("client-internet");
	if (enabled) await tickUplinkShaper();
}

export async function tickUplinkShaper(): Promise<void> {
	if (!enabled) return;
	// Steering read failures are reported (rate-limited) under their own intent.
	let intent = "steering";
	try {
		const steering = await readDesiredSteeringState();
		if ("pending" in steering) return;
		const telemetry = buildLinkTelemetry()?.links ?? [];
		const update = {
			streaming: getStreamLifecycleState() === "streaming",
			sharedUplinks: steering.uplinks.map((uplink) => ({
				identity: uplink.identity,
				ifname: uplink.ifname,
				mark: uplink.mark,
			})),
			telemetry: telemetry.map((sample) => ({
				iface: sample.iface,
				rttMs: sample.rtt_ms,
				nakCount: sample.nak_count,
				stale: sample.stale,
			})),
		};
		intent = shaperIntent(update);
		if (!failures.shouldAttempt(intent)) return;
		await coordinator.update(update);
		failures.recordSuccess();
	} catch (error) {
		publishShaperUnavailable(error);
		failures.recordFailure(intent, error);
	}
}

export async function stopUplinkShaper(): Promise<void> {
	if (!enabled) return;
	enabled = false;
	await applier.teardown();
}

export function getUplinkShaperMode(): "idle" | "streaming" {
	return mode;
}

async function readRecordedRoots(): Promise<Record<string, RootQdisc>> {
	return readShaperOwnership(SHAPER_OWNERSHIP_PATH);
}

async function writeRecordedRoots(
	roots: Record<string, RootQdisc>,
): Promise<void> {
	const temp = `${SHAPER_OWNERSHIP_PATH}.${process.pid}.tmp`;
	await Bun.write(temp, `${JSON.stringify(roots)}\n`);
	await rename(temp, SHAPER_OWNERSHIP_PATH);
}
