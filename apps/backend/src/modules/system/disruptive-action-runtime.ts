import { setup } from "../setup.ts";
import { carryingTracker } from "./carrying.ts";
import {
	type DisruptiveActionDecision,
	decideDisruptiveAction,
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
import {
	type CarryingWaiver,
	getStreamLiveness,
} from "./stream-liveness-source.ts";
import {
	getOrchestratorDisruptionBusyReasons,
	isDisruptiveUpdateAuthoritySettled,
} from "./update-orchestrator/runtime.ts";

/**
 * What a phone-only box may leave out of the liveness answer. Power-off waives
 * the restart window's blanket hold and nothing else. A restart waives client
 * traffic, and only after that window and with the operator's acceptance.
 */
function phoneOnlyWaiver(options?: {
	readonly powerAction?: PowerAction;
	readonly acceptCarryingCost?: boolean;
}): CarryingWaiver {
	if (setup.engine !== "none") return {};
	const startupCheck = carryingTracker.startupChecking(performance.now());
	return {
		waiveCarryingStartupHold:
			options?.powerAction === "poweroff" && startupCheck,
		waiveCarrying:
			options?.powerAction === "reboot" &&
			options.acceptCarryingCost === true &&
			!startupCheck,
	};
}

export function getDisruptiveActionDecision(options?: {
	readonly heldBy?: symbol;
	readonly scope?: "stale-services";
	readonly powerAction?: PowerAction;
	/** This request's own read from `readDisruptivePowerEvidence`. */
	readonly powerEvidence?: DisruptivePowerEvidence | null;
	/**
	 * A local operator confirmed a restart after reading what it cuts for a
	 * device that sends through the box. See `phoneOnlyWaiver`: the box's own
	 * stream, the startup check and an update still refuse.
	 */
	readonly acceptCarryingCost?: boolean;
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
	return decideDisruptiveAction({
		// Encoder uncertainty always keeps refusing, and so does client traffic
		// that no waiver covers.
		streamLiveness: getStreamLiveness(phoneOnlyWaiver(options)),
		updateBusy: [
			...getOrchestratorDisruptionBusyReasons({
				bootNeutral: options?.powerAction === undefined,
				powerEvidence: options?.powerEvidence ?? null,
			}).filter(
				(reason) =>
					options?.scope !== "stale-services" ||
					reason !== "restarting-services",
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
	});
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
