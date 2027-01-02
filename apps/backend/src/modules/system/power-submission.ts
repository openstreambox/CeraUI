import type { PowerFailureReason } from "@ceraui/rpc";
import { logger } from "../../helpers/logger.ts";
import { emitDeviceEvent } from "../events/device-emit.ts";
import { notePlannedShutdown } from "../streaming/armed-stream-marker.ts";
import { notifyDisruptiveActionRefused } from "./disruptive-action-refusal.ts";
import {
	classifyPowerFailure,
	type DisruptivePowerEvidence,
	isPositiveDisruptiveFailure,
	PowerSubmissionError,
	reservePowerAction,
} from "./disruptive-action-reservation.ts";
import { getDisruptiveActionDecision } from "./disruptive-action-runtime.ts";
import {
	type PowerRunnerOutcome,
	trackBrokerRequest,
} from "./power-admission.ts";

export function submitPowerCommand(
	command: "reboot" | "poweroff",
	runner: (command: "reboot" | "poweroff") => PowerRunnerOutcome | undefined,
	powerEvidence: DisruptivePowerEvidence | null = null,
	options: { readonly acceptCarryingCost?: boolean } = {},
): { success: boolean; error?: string; failureReason?: PowerFailureReason } {
	const acceptCarryingCost =
		command === "reboot" && options.acceptCarryingCost === true;
	const admission = reservePowerAction(
		getDisruptiveActionDecision({
			powerAction: command,
			powerEvidence,
			acceptCarryingCost,
		}),
		command,
	);
	if (!admission.allowed) {
		emitDeviceEvent("power_action_refused", { reason: admission.reason });
		notifyDisruptiveActionRefused(admission.reason);
		return { success: false, error: admission.reason };
	}
	if (acceptCarryingCost)
		logger.info(
			"System: restart confirmed although a device may be sending through the box",
		);
	let effectInvoked = false;
	try {
		notePlannedShutdown(command);
		emitDeviceEvent("shutdown_requested", { action: command, origin: "local" });
		effectInvoked = true;
		const outcome = runner(command);
		admission.reservation.releaseAfterCompletion();
		// The broker admitted the request and finishes it later: only its
		// correlated definite failure releases the reservation again.
		if (outcome?.brokerRequestId)
			trackBrokerRequest(
				outcome.brokerRequestId,
				admission.reservation.releaseAfterFailure,
			);
		return { success: true };
	} catch (error) {
		if (!effectInvoked || isPositiveDisruptiveFailure(error))
			admission.reservation.releaseAfterFailure();
		logger.error("System power submission failed", { command, error });
		return {
			success: false,
			failureReason:
				error instanceof PowerSubmissionError
					? classifyPowerFailure(error.exitCode, error.stderr)
					: "shutdown_unavailable",
			error: error instanceof Error ? error.message : "power_submission_failed",
		};
	}
}
