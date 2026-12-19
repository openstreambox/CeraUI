/**
 * How long an RPC call waits for its reply before it rejects. A rejection here
 * means the reply never arrived, NOT that the device refused: the procedure may
 * still be running on the device (an OS install answers only once staging is
 * done). Its own module so a surface can size its busy state from it without
 * importing the transport.
 */
export const RPC_CALL_TIMEOUT_MS = 30_000;

/** A call whose reply never arrived in time: the device may still be running it, and still answer. */
export class CallTimeoutError extends Error {}

/** Explicit budgets for operations that can legitimately exceed the default call window. */
export const PROCEDURE_TIMEOUT_MS: Readonly<Record<string, number>> = {
	"streaming.start": 75_000,
	// Two 15 s journal attempts plus cancellation, redaction and delivery.
	"system.getLog": 45_000,
	"system.getSyslog": 45_000,
	// Boot sweep + pre-open sweep + open/rollback + retirement, plus identity reads.
	"wifi.portal": 540_000,
	"modems.esimOperation": 245_000,
	// The backend waits up to 150 s for a restarted modem; the reply follows.
	"modems.restart": 175_000,
	// A save normally answers within about 15 s. On an FM350 the device writes
	// the APN into the module's attach profile and waits for it to register;
	// that part ends 75 s after the save started. Up to three 3 s reads, the
	// dial (10 s plus 2 s), a module restart when the write did not help (up to
	// 10 s), giving back NetworkManager's autoconnect (3 s) and a 3 s read of the
	// modem's row follow it.
	"modems.configure": 120_000,
	// The device bounds a support bundle at 60 s; leave room for delivery.
	"logs.previewBundle": 75_000,
	"logs.createBundle": 75_000,
	// Storage and cleanup: the device bound plus 15 s, rounded up to 5 s (sizing in client.ts).
	"logs.getStorage": 60_000,
	"logs.setRetention": 135_000,
	"logs.deleteLegacyDebug": 75_000,
	"logs.clearAll": 210_000,
	// Remote access: the device waits up to 50s for tailscaled's answer to a
	// join (longer when a tailnet admin must approve the device), and the
	// on/off switch runs a bounded reconnect. Keep above both.
	"system.tailscaleJoin": 75_000,
	"system.tailscaleSetEnabled": 75_000,
	"system.tailscaleLogout": 75_000,
	// The image oneshots wait out their own timeouts (60s and 300s).
	"devices.retryPort": 70_000,
	"devices.usb2": 320_000,
};

export function rpcCallTimeoutMs(path: string): number {
	return PROCEDURE_TIMEOUT_MS[path] ?? RPC_CALL_TIMEOUT_MS;
}
