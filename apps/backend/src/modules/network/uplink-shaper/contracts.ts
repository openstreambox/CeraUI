import { UPLINK_MARK_MASK } from "../uplink-steering/contracts.ts";

export const SHAPER_CONFIG = {
	tickMs: 5_000,
	floorBps: 1_000_000,
	ceilingBps: 20_000_000,
	bootstrapCapBps: 4_000_000,
	additiveStepBps: 500_000,
	multiplicativeDecrease: 0.7,
	rttInflationRatio: 1.35,
	/**
	 * RTT inflation also needs this much absolute excess over the baseline. On a
	 * 3.4 ms LAN path 1.35 times the baseline is 1.2 ms of jitter, which cut the
	 * cap every few ticks and replaced it on every tick in between. From a 29 ms
	 * baseline upwards (cellular) the ratio is the larger margin and decides.
	 */
	rttInflationMinMs: 10,
	baselineEwmaAlpha: 0.15,
	backlogThresholdBytes: 32_768,
	backlogCongestedTicks: 2,
	rootHandle: "ca00:",
	/** Where release puts the recorded root back; see the applier's release. */
	restoreHandle: "ca0f:",
	clientHandle: "ca20:",
	clientClassId: "ca20:1",
	markMask: UPLINK_MARK_MASK,
} as const;

export const SHAPER_OWNERSHIP_PATH =
	"/run/ceralive/uplink-shaper-roots.json" as const;

export type ShaperMode = "idle" | "streaming";
export type ShaperAlgorithm = "cake" | "htb-fq_codel";

export interface SharedShaperUplink {
	readonly identity: string;
	readonly ifname: string;
	readonly mark: number;
}

export interface ShapedUplink {
	readonly ifname: string;
	readonly mark: number;
	readonly capBps: number;
}

export interface ShaperApplyRequest {
	readonly mode: ShaperMode;
	readonly uplinks: readonly ShapedUplink[];
}

export interface ShaperTelemetry {
	readonly iface: string;
	readonly rttMs: number;
	readonly nakCount: number;
	readonly stale: boolean;
}

export interface ShaperUpdate {
	readonly streaming: boolean;
	readonly sharedUplinks: readonly SharedShaperUplink[];
	readonly telemetry: readonly ShaperTelemetry[];
}

export type ShaperUnavailableReason =
	| "foreign_qdisc"
	| "qdisc_inventory_failed"
	| "tc_apply_failed";

export class ShaperUnavailableError extends Error {
	readonly reason: ShaperUnavailableReason;

	constructor(reason: ShaperUnavailableReason, detail?: string) {
		super(detail ?? reason);
		this.name = "ShaperUnavailableError";
		this.reason = reason;
	}
}

/**
 * `tc qdisc show` listed no root. A device whose root was deleted while it was
 * down (or that was never up) holds the kernel's noop qdisc, which tc omits.
 * This is an answer about the device, not a failed read.
 */
export class NoRootQdiscError extends ShaperUnavailableError {
	constructor() {
		super("qdisc_inventory_failed", "tc reported no root qdisc");
		this.name = "NoRootQdiscError";
	}
}
