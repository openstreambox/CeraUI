import type { LifecycleState } from "@ceraui/rpc/schemas";
import { setup } from "../setup.ts";
import { getStreamLifecycleState } from "../streaming/stream-lifecycle-status.ts";
import { isStreamLaunchPending } from "../streaming/stream-liveness.ts";
import { carryingTracker, getCarryingLiveness } from "./carrying.ts";
import {
	type DisruptiveActionDecision,
	decideDisruptiveAction,
	type UpdateBusyReason,
} from "./disruptive-action-gate.ts";
import {
	type DisruptivePowerEvidence,
	isActiveDisruptiveOwner,
	isDisruptiveActionPending,
	type PowerAction,
	pendingPowerOwner,
} from "./disruptive-action-reservation.ts";
import { getBootReadiness } from "./readiness.ts";
import { isSoftwareUpdateRecoveryInconclusive } from "./software-update-recovery.ts";
import { isUpdating } from "./software-updates.ts";
import { getStreamLiveness } from "./stream-liveness-source.ts";
import {
	getOrchestratorDisruptionBusyReasons,
	isDisruptiveUpdateAuthoritySettled,
} from "./update-orchestrator/runtime.ts";

/**
 * The one update step each scope may run beside; every other reason still
 * refuses. The stale-service restart is itself that step. Stopping sshd, or
 * starting it once this boot's SSH hardening has succeeded, writes nothing the
 * local slot mirror copies, and a stream may start during that mirror too, so
 * it need not wait the couple of minutes the first mirror after a fresh card
 * takes. `startStopSsh` asks without the scope for any other start.
 */
const SCOPE_PASSES = {
	"stale-services": "restarting-services",
	"ssh-service": "syncing",
} as const satisfies Record<string, UpdateBusyReason>;

export type DisruptiveActionScope = keyof typeof SCOPE_PASSES;

export function getDisruptiveActionDecision(options?: {
	readonly heldBy?: symbol;
	readonly scope?: DisruptiveActionScope;
	readonly powerAction?: PowerAction;
	/** This request's own read from `readDisruptivePowerEvidence`. */
	readonly powerEvidence?: DisruptivePowerEvidence | null;
	/**
	 * The operator confirmed an unknown answer (Reboot, Start SSH). It counts
	 * only while client traffic reads idle: then the unknown part is the box's
	 * own engine, which may never answer again. Client traffic that is still
	 * being checked settles by itself, so it keeps refusing.
	 */
	readonly confirmUnknown?: boolean;
}): DisruptiveActionDecision {
	if (options?.heldBy !== undefined && !isActiveDisruptiveOwner(options.heldBy))
		return { allowed: false, reason: "update_in_progress" };
	if (
		isDisruptiveActionPending() &&
		options?.heldBy === undefined &&
		(options?.powerAction === undefined ||
			pendingPowerOwner(options.powerAction) === undefined)
	)
		return { allowed: false, reason: "update_in_progress" };
	return decideDisruptiveAction(
		{
			// A phone-only box may power off while only the restart window's blanket
			// carrying hold says unknown. Encoder uncertainty and client traffic that
			// is still qualifying keep refusing.
			streamLiveness: getStreamLiveness({
				waiveCarryingStartupHold:
					options?.powerAction === "poweroff" &&
					setup.engine === "none" &&
					carryingTracker.startupChecking(performance.now()),
			}),
			updateBusy: [
				...getOrchestratorDisruptionBusyReasons({
					bootNeutral: options?.powerAction === undefined,
					powerEvidence: options?.powerEvidence ?? null,
				}).filter(
					(reason) =>
						options?.scope === undefined ||
						reason !== SCOPE_PASSES[options.scope],
				),
				...(isUpdating() ? ["package-install" as const] : []),
				...(isSoftwareUpdateRecoveryInconclusive()
					? ["update-recovery" as const]
					: []),
				...(!isDisruptiveUpdateAuthoritySettled() &&
				getBootReadiness().degradedSubsystems.includes(
					"update-orchestrator-maintenance",
				)
					? ["maintenance" as const]
					: []),
			],
		},
		{
			confirmUnknown:
				options?.confirmUnknown === true && isUnknownOperatorConfirmable(),
		},
	);
}

// Lifecycles in which nothing is bringing a stream up or keeping one on air:
// the session is settled, stuck reconciling, or ending one. A Start awaiting
// its engine reads unknown too, but that stream is wanted.
const CONFIRMABLE_LIFECYCLES: ReadonlySet<LifecycleState> = new Set([
	"idle",
	"reconciling",
	"stopping",
	"stop_failed",
]);

/**
 * Whether the operator may go on past an unknown stream answer: only the box's
 * own engine is unaccounted for. Client traffic still being checked and a
 * Start still in flight keep refusing.
 */
function isUnknownOperatorConfirmable(): boolean {
	return (
		getCarryingLiveness() === "idle" &&
		CONFIRMABLE_LIFECYCLES.has(getStreamLifecycleState()) &&
		!isStreamLaunchPending()
	);
}

const REMOTE_DISRUPTIVE_TYPES: ReadonlySet<string> = new Set([
	"system.reboot",
	"device.factoryReset",
]);

/** Remote self_fencing admission: reboot and factory reset use the same gate. */
export function admitRemoteDisruptiveAction(
	type: string,
	powerEvidence: DisruptivePowerEvidence | null = null,
): { ok: true } | { ok: false; refusal: string } {
	if (!REMOTE_DISRUPTIVE_TYPES.has(type)) return { ok: true };
	const decision = getDisruptiveActionDecision({
		powerAction: type === "system.reboot" ? "reboot" : "factory-reset",
		powerEvidence,
	});
	return decision.allowed
		? { ok: true }
		: { ok: false, refusal: decision.reason };
}
