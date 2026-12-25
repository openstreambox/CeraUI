/**
 * The address of the visitor behind a TCP request.
 *
 * On images with the front door every browser reaches this server through it,
 * so the TCP peer is always 127.0.0.1. The front door names the peer it
 * accepted in `X-Ceralive-Peer` (one IP literal, no port, no zone) and removes
 * any copy a client sent. The header is believed only from loopback; anywhere
 * else the TCP peer is the visitor.
 *
 * The address orders password checks and keeps the kiosk exchange on the
 * device. It never signs anyone in.
 */
import { isIP } from "node:net";

import { isLoopbackIp } from "../modules/ui/kiosk-token.ts";

export const PEER_HEADER = "X-Ceralive-Peer";

function plain(address: string | null | undefined): string | undefined {
	const value = address?.trim().replace(/^::ffff:(?=\d+\.)/i, "");
	return value && isIP(value) !== 0 ? value.toLowerCase() : undefined;
}

/** The visitor's address: the front door's word for it, else the TCP peer. */
export function visitorAddress(
	headers: Headers,
	tcpPeer: string | undefined,
): string | undefined {
	const peer = plain(tcpPeer);
	return isLoopbackIp(peer) ? (plain(headers.get(PEER_HEADER)) ?? peer) : peer;
}
