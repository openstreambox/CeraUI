import type { ModemMutationRefusal } from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { currentLifecycleHolder } from "../streaming/lifecycle-admission.ts";
import { isRecoveryPending } from "../streaming/recovery-barrier.ts";
import type {
	AutomaticRecovery,
	RecoveryTrafficVeto,
} from "./automatic-recovery-codes.ts";
import type { ModemId } from "./modem-registration.ts";

/** Record changes in the reason a poll could not act on a registered modem. */
const held: Record<AutomaticRecovery, Map<ModemId, string>> = {
	data_session_reconnect: new Map(),
	ready_redial: new Map(),
	first_activation: new Map(),
};

function changed(recovery: AutomaticRecovery, id: ModemId, cause: string) {
	const causes = held[recovery];
	if (causes.get(id) === cause) return false;
	causes.set(id, cause);
	return true;
}

export function noteRecoveryLeaseRefusal(
	recovery: AutomaticRecovery,
	id: ModemId,
	refusal: ModemMutationRefusal,
): void {
	const lifecycleHolder = currentLifecycleHolder() ?? "none";
	const recoveryPending = isRecoveryPending();
	if (
		!changed(recovery, id, `${refusal}:${lifecycleHolder}:${recoveryPending}`)
	)
		return;
	logger.warn("modem recovery held back: lease refused", {
		id,
		recovery,
		refusal,
		lifecycleHolder,
		recoveryPending,
	});
}

export function noteRecoveryTrafficVeto(
	id: ModemId,
	recoveryTraffic: RecoveryTrafficVeto,
): void {
	const recovery = "data_session_reconnect";
	if (!changed(recovery, id, recoveryTraffic)) return;
	logger.warn("modem recovery held back: stream traffic veto", {
		id,
		recovery,
		recoveryTraffic,
	});
}

export function clearRecoveryLog(
	recovery: AutomaticRecovery,
	id: ModemId,
): void {
	if (held[recovery].delete(id))
		logger.info("modem recovery no longer held back", { id, recovery });
}

export function forgetModemRecoveryLogs(id: ModemId): void {
	for (const causes of Object.values(held)) causes.delete(id);
}
