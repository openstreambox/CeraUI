import {
	nextRevision,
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

/**
 * What a client that just signed in is told about the notice, after the
 * replay of what is shown now.
 *
 * The replay only adds. A page that stayed open while the backend restarted
 * still shows the notice the earlier process raised, and this process takes
 * away only a notice it holds (above): a Start at boot that streams now
 * would leave "Automatic stream start failed" on that page. So unless this
 * process holds the notice, the page is told to drop it, typed and in the
 * form pages before #183 read. That includes a boot whose own Start has not
 * run yet: a process that holds no notice has no failed Start at boot to
 * report, the earlier failure stays in the device log, and a Start at boot
 * that fails in this process raises the notice again.
 */
export function autostartFailureNoticeAtSignIn(): readonly unknown[] {
	if (notificationExists(AUTOSTART_FAILED_NOTICE)) return [];
	return [
		{ remove: [{ id: AUTOSTART_FAILED_NOTICE, revision: nextRevision() }] },
		{ remove: [AUTOSTART_FAILED_NOTICE] },
	];
}
