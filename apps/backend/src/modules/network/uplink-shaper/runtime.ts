import { rename } from "node:fs/promises";
import { logger } from "../../../helpers/logger.ts";
import { buildLinkTelemetry } from "../../streaming/link-telemetry.ts";
import { getStreamLifecycleState } from "../../streaming/stream-lifecycle-status.ts";
import { hasCapability } from "../../system/board-capabilities.ts";
import { applyTrafficControl } from "../uplink-sharing.ts";
import { readDesiredSteeringState } from "../uplink-steering/state-builder.ts";
import { type RootQdisc, UplinkShaperApplier } from "./applier.ts";
import {
	SHAPER_OWNERSHIP_PATH,
	type ShaperAlgorithm,
	type ShaperUpdate,
} from "./contracts.ts";
import { UplinkShaperCoordinator } from "./coordinator.ts";
import { UplinkShaperFailureReporter } from "./failure-report.ts";
import { readShaperOwnership } from "./ownership-authority.ts";
import { publishShaperAvailable, publishShaperUnavailable } from "./status.ts";
import {
	readClientBacklog,
	readQdiscTree,
	readShaperFilters,
} from "./tc-runtime.ts";
import { runShaperTick } from "./tick.ts";

const applier = new UplinkShaperApplier({
	readQdiscs: readQdiscTree,
	readFilters: readShaperFilters,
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
let algorithm: ShaperAlgorithm = "cake";

const coordinator = new UplinkShaperCoordinator({
	apply: async (request) => {
		algorithm = await applier.apply(request);
		mode = request.mode;
		publishShaperAvailable(mode, algorithm);
	},
	readBacklog: (ifname) => applier.clientBacklog(ifname),
});

export async function initUplinkShaper(): Promise<void> {
	enabled = await hasCapability("client-internet");
	if (enabled) await tickUplinkShaper();
}

export async function tickUplinkShaper(): Promise<void> {
	if (!enabled) return;
	await runShaperTick({
		readUpdate: readShaperUpdate,
		update: (update) => coordinator.update(update),
		failures,
		publishAvailable: () => publishShaperAvailable(mode, algorithm),
		publishUnavailable: publishShaperUnavailable,
	});
}

async function readShaperUpdate(): Promise<ShaperUpdate | undefined> {
	const steering = await readDesiredSteeringState();
	if ("pending" in steering) return undefined;
	const telemetry = buildLinkTelemetry()?.links ?? [];
	return {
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
