/**
 * What a socket may send before it signed in.
 *
 * A page that is not signed in sends its sign-in, the first password and its
 * heartbeat answers: a handful of small frames. Each refused call costs a
 * dispatch, an answer and a log line, so a socket that sends them without end
 * slows the status updates of the signed-in page and fills the log.
 */
import { logger } from "../helpers/logger.ts";
import { getms } from "../helpers/time.ts";
import type { AppWebSocket } from "./types.ts";

export const UNSIGNED_FRAME_CHARS = 64 * 1024;
export const UNSIGNED_FRAMES = 100;
export const UNSIGNED_WINDOW_MS = 10_000;

const sockets = new WeakMap<
	AppWebSocket,
	{ since: number; frames: number; shut: boolean }
>();

/** Whether to read this frame; closes the socket on the first one too many. */
export function admitUnsignedFrame(ws: AppWebSocket, length: number): boolean {
	const now = getms();
	let seen = sockets.get(ws);
	if (!seen) {
		seen = { since: now, frames: 0, shut: false };
		sockets.set(ws, seen);
	}
	// Frames that arrived together with the last one are still delivered.
	if (seen.shut) return false;
	if (now - seen.since >= UNSIGNED_WINDOW_MS) {
		seen.since = now;
		seen.frames = 0;
	}
	seen.frames += 1;
	const large = length > UNSIGNED_FRAME_CHARS;
	if (!large && seen.frames <= UNSIGNED_FRAMES) return true;
	seen.shut = true;
	logger.warn("rpc: closed a socket that is not signed in", {
		module: "rpc.adapter",
		reason: large ? "frame too large" : "too many frames",
	});
	if (large) ws.close(1009, "Message too large");
	else ws.close(1008, "Too many messages");
	return false;
}
