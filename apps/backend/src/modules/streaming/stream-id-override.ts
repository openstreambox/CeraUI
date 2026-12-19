import type { StreamingConfigInput } from "@ceraui/rpc/schemas";

import { parseNamespacedRelayId } from "../../helpers/config-schemas.ts";

type Destination = Pick<
	StreamingConfigInput,
	| "relay_server"
	| "relay_account"
	| "relay_streamid_override"
	| "srtla_addr"
	| "srtla_port"
	| "srt_streamid"
>;

/** The relay list and the preload write the same id with and without provider. */
function sameRelayId(saved: string | undefined, requested: string): boolean {
	if (saved === undefined) return false;
	const a = parseNamespacedRelayId(saved);
	const b = parseNamespacedRelayId(requested);
	return (
		a.serverId === b.serverId &&
		(a.providerId === undefined ||
			b.providerId === undefined ||
			a.providerId === b.providerId)
	);
}

/** Do both send to the same receiver, with the same account or stream ID? */
export function sameDestination(a: Destination, b: Destination): boolean {
	const sameReceiver = b.relay_server
		? sameRelayId(a.relay_server, b.relay_server)
		: !a.relay_server &&
			a.srtla_addr === b.srtla_addr &&
			a.srtla_port === b.srtla_port;
	const sameStreamId = b.relay_account
		? sameRelayId(a.relay_account, b.relay_account)
		: !a.relay_account && (a.srt_streamid ?? "") === (b.srt_streamid ?? "");
	return sameReceiver && sameStreamId;
}

/**
 * Must the saved stream ID override go, because `requested` sends elsewhere?
 * An override outranks every other stream ID, so one kept from the previous
 * destination would hand its key to the new receiver.
 *
 * A request that names an override decides for itself. Naming the saved relay
 * and account again keeps it. For a manual receiver or a stream ID of its own,
 * a `save` always drops it, so saving again repairs a box that holds a stale
 * one. A `start` repeats the saved address and cannot see the override, so it
 * drops it only when the destination differs.
 */
export function dropsStreamIdOverride(
	saved: Destination,
	requested: Destination,
	by: "save" | "start",
): boolean {
	if (!saved.relay_streamid_override) return false;
	if (requested.relay_streamid_override !== undefined) return false;

	if (requested.relay_server) {
		if (!sameRelayId(saved.relay_server, requested.relay_server)) return true;
	} else if (
		requested.srtla_addr ||
		// A save ignores a port without its address, a Start sends to it.
		(by === "start" && requested.srtla_port !== undefined)
	) {
		if (
			by === "save" ||
			saved.relay_server ||
			(requested.srtla_addr || saved.srtla_addr) !== saved.srtla_addr ||
			(requested.srtla_port ?? saved.srtla_port) !== saved.srtla_port
		)
			return true;
	}

	if (requested.relay_account)
		return !sameRelayId(saved.relay_account, requested.relay_account);
	return (
		requested.srt_streamid !== undefined &&
		(by === "save" ||
			Boolean(saved.relay_account) ||
			requested.srt_streamid !== saved.srt_streamid)
	);
}
