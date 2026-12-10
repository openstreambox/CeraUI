import {
	notificationExists,
	notificationRemove,
} from "../../ui/notifications.ts";

// Apart from autostart.ts: the session owner takes the notice away at every
// commit to streaming, and autostart.ts itself starts through the session
// owner.

/** The notice a Start at boot leaves when it ends without a stream. */
export const AUTOSTART_FAILED_NOTICE = "stream_autostart_failed";

/**
 * A stream has started, whoever asked for it: the notice that the automatic
 * start left the box without one is out of date.
 */
export function clearAutostartFailureNotice(): void {
	if (notificationExists(AUTOSTART_FAILED_NOTICE))
		notificationRemove(AUTOSTART_FAILED_NOTICE);
}
