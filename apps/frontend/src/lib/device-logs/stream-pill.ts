export type StreamPillState = "live" | "idle" | "offline" | "unconfirmed";

/**
 * Offline wins, so a dropped connection never reads as live (the HUD's rule).
 * A stream the device cannot confirm ended is never idle either.
 */
export function streamPillState(
	streaming: boolean,
	offline: boolean,
	unconfirmed: boolean,
): StreamPillState {
	if (offline) return "offline";
	if (streaming) return "live";
	return unconfirmed ? "unconfirmed" : "idle";
}
