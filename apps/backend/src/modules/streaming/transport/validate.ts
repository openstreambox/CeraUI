/*
    CeraUI - web UI for the CERALIVE project
    Copyright (C) 2024-2025 CeraLive project


    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/**
 * Post-connection reachability probe.
 *
 * The relay-validate RPC's final stage: once the host has been DNS-resolved to
 * an IP, prove the operator's `addr:port` is actually reachable WITHOUT opening
 * a full SRT/SRTLA session. An SRTLA receiver drops every packet that is not a
 * registration, so this sends a registration for a group that does not exist on
 * a *connected* UDP socket, repeats it every second, and waits — bounded by a
 * hard timeout — for one of three outcomes:
 *
 *   • a reply datagram          → reachable (peer is alive and answered)
 *   • an ICMP port-unreachable  → refused   (surfaced as the socket `error`
 *                                 handler on a connected UDP socket)
 *   • neither within `timeoutMs`→ timeout   (dropped / filtered / silent)
 *
 * The probe is fully async (no synchronous network I/O) and self-bounding: the
 * timer guarantees the promise settles within `timeoutMs` even if the OS never
 * reports anything, so it can never wedge the event loop.
 *
 * NOTE: `Bun.udpSocket` does NOT perform DNS resolution (`send`/`connect` take
 * IPs only), so callers MUST pass an already-resolved IP — the `dns` stage in
 * the procedure does that resolution and hands the IP down here.
 */

import { isIP } from "node:net";

import { logger } from "../../../helpers/logger.ts";

/** Hard upper bound on how long a single probe may run. */
export const PROBE_TIMEOUT_MS = 3000;

/** A lost datagram must not read as a silent receiver, so the probe is repeated. */
const PROBE_REPEAT_MS = 1000;

/**
 * An SRTLA REG2 for a random group. The receiver answers it with REG_NGP ("no
 * such group") and stores nothing. REG1 would leave a pending group behind.
 */
function probePacket(): Uint8Array {
	const packet = crypto.getRandomValues(new Uint8Array(258));
	packet[0] = 0x92;
	packet[1] = 0x01;
	return packet;
}

/** Outcome of a reachability probe. */
export type ProbeResult =
	| { reachable: true }
	| { reachable: false; reason: "timeout" | "refused" };

/**
 * Probe `ip:port` for UDP reachability, bounded by `timeoutMs`.
 *
 * @param ip        An already-resolved IPv4/IPv6 address (NOT a hostname).
 * @param port      Destination port.
 * @param timeoutMs Hard timeout; the promise always settles within this window.
 */
export async function probeReachability(
	ip: string,
	port: number,
	timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
	if (isIP(ip) === 0)
		throw new TypeError("UDP reachability requires an IP literal");
	return await new Promise<ProbeResult>((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let repeat: ReturnType<typeof setInterval> | undefined;
		let socket: Awaited<ReturnType<typeof Bun.udpSocket>> | undefined;

		const finish = (result: ProbeResult): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			if (repeat !== undefined) clearInterval(repeat);
			try {
				socket?.close();
			} catch {
				// socket may already be closed/closing — ignore.
			}
			resolve(result);
		};

		timer = setTimeout(
			() => finish({ reachable: false, reason: "timeout" }),
			timeoutMs,
		);

		Promise.resolve()
			.then(() =>
				Bun.udpSocket({
					hostname: isIP(ip) === 6 ? "::" : "0.0.0.0",
					connect: { hostname: ip, port },
					socket: {
						// Any inbound datagram from the connected peer proves reachability.
						data(): void {
							finish({ reachable: true });
						},
						// On a connected UDP socket an ICMP port-unreachable surfaces here.
						error(): void {
							finish({ reachable: false, reason: "refused" });
						},
					},
				}),
			)
			.then((s) => {
				if (settled) {
					try {
						s.close();
					} catch {
						// already settled (e.g. immediate timeout) — just drop it.
					}
					return;
				}
				socket = s;

				const packet = probePacket();
				const send = (): void => {
					try {
						s.send(packet);
					} catch {
						// A synchronous send failure (e.g. instant ECONNREFUSED) means
						// the peer rejected us outright.
						finish({ reachable: false, reason: "refused" });
					}
				};
				repeat = setInterval(send, PROBE_REPEAT_MS);
				send();
			})
			.catch((err) => {
				// Bun system errors carry a code; family availability is a normal
				// reachability failure, while unexpected setup errors must reject.
				if (
					err instanceof Error &&
					"code" in err &&
					[
						"ENETUNREACH",
						"EHOSTUNREACH",
						"EAFNOSUPPORT",
						"EADDRNOTAVAIL",
					].includes(String(err.code))
				) {
					logger.debug("probeReachability: socket setup failed", { err });
					finish({ reachable: false, reason: "refused" });
				} else {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					reject(err);
				}
			});
	}).catch((err: unknown): ProbeResult => {
		if (
			err instanceof Error &&
			"code" in err &&
			(err.code === "ENETUNREACH" || err.code === "EHOSTUNREACH")
		) {
			logger.debug("probeReachability: socket setup failed", { err });
			return { reachable: false, reason: "refused" };
		}
		throw err;
	});
}
