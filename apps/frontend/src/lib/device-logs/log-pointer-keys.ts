/**
 * The messages whose English text sends the operator to Settings → System Logs,
 * and so render a "View logs" action beside them. `log-pointer-keys.test.ts`
 * derives this set from the catalog and asserts equality.
 */
import type { Notification } from "@ceraui/rpc/schemas";

import {
	AUTOSTART_FAILED_GENERIC_KEY,
	AUTOSTART_FAILED_NOTICE_KEY,
	autostartFailureReasonKey,
} from "../streaming/autostart-failure-notice";
import {
	UPDATE_REFUSED_NOTICE_KEY,
	updateRefusalReasonKey,
} from "../updates/update-refusal-notice";

// Typed to accept an absent key, which is simply not a member.
export const LOG_POINTER_KEYS: ReadonlySet<string | undefined> = new Set([
	"live.encoder.applyPhase.reasonUnknown",
	"live.startFailure.notRetriable",
	"live.startFailure.retriedThenFailed",
	"network.modem.refusal.writeFailed",
	"network.modem.usbMode.reason.transaction_error",
	"notifications.streamAutostartBusyFailed",
	"notifications.streamAutostartFailedGeneric",
	"notifications.streamAutostartNoLinksFailed",
	"notifications.streamRecoveryFailed",
	"notifications.streamRecoveryFailedAfterRestart",
	"notifications.streamStartEngineRestartingFailed",
	"notifications.streamStartEngineUnavailableFailed",
	"notifications.streamStartInternalFailed",
	"notifications.streamStartInvalidFailed",
	"notifications.streamStartProtocolFailed",
	"notifications.streamStartTimeoutFailed",
	"notifications.updateRefusedGeneric",
	"settings.updates.cleanup_warning.post_clean_failed",
	"settings.updates.credentials.rejectedBody",
	"settings.updates.failedReasonGeneric",
	"settings.updates.kernel.reason.generic",
	"settings.updates.refusal.generic",
	"settings.updates.update_preflight_failed.apt_config_failed",
	"settings.updates.update_preflight_failed.archive_path_invalid",
	"settings.updates.update_preflight_failed.insufficient_space",
	"settings.updates.update_preflight_failed.pre_clean_failed",
	"settings.updates.update_preflight_failed.stat_failed",
	"settings.updates.update_preflight_failed.statfs_failed",
	"settings.updates.update_preflight_failed.value_out_of_range",
]);

/**
 * The key a notification's text comes from; a refusal reads as its reason's
 * sentence, and a failed automatic start with no sentence of its own as the
 * copy that points to the logs.
 */
export function notificationLogKey(
	notification: Pick<Notification, "key" | "params">,
): string | undefined {
	if (notification.key === UPDATE_REFUSED_NOTICE_KEY)
		return updateRefusalReasonKey(notification.params?.reason);
	if (
		notification.key === AUTOSTART_FAILED_NOTICE_KEY &&
		autostartFailureReasonKey(notification.params) === undefined
	)
		return AUTOSTART_FAILED_GENERIC_KEY;
	return notification.key;
}
