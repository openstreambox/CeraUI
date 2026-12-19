/**
 * The stream's own rate on each bonded link, from srtla_send's telemetry.
 *
 * A link row shows two measured numbers side by side and derives nothing
 * from them: the interface's own rate from the kernel counters (everything
 * the link sends, the stream included, and also devices on the hotspot or a
 * relay), and the sender's measured rate for the stream on that link
 * (`bitrate_bps`, the figure Share is made of). The two are sampled at
 * different points and over different intervals, so their difference is not
 * shown as a reading of its own.
 *
 * Pure and rune-free.
 */
import type {
	LinkTelemetryEntry,
	LinkTelemetryMessage,
} from "@ceraui/rpc/schemas";

type Row = Pick<
	LinkTelemetryEntry,
	"iface" | "device_iface" | "stale" | "bitrate_bps"
>;
type Feed = Pick<LinkTelemetryMessage, "stale"> & {
	links: readonly Row[];
};

/**
 * The stream's measured rate per device, in kbps, from the sender's fresh
 * rows. A CLAT translator's row counts for its modem, beside any native row.
 * A device is left out when one of its fresh rows reports no rate: part of an
 * unknown is unknown. An absent or stale feed gives an empty map.
 */
export function streamKbpsByDevice(
	feed: Feed | null | undefined,
): Map<string, number> {
	const kbps = new Map<string, number>();
	if (!feed || feed.stale === true) return kbps;
	const unknown = new Set<string>();
	for (const row of feed.links) {
		if (row.stale === true) continue;
		const device = row.device_iface ?? row.iface;
		const bps = row.bitrate_bps;
		if (typeof bps !== "number" || !Number.isFinite(bps) || bps < 0) {
			unknown.add(device);
			continue;
		}
		kbps.set(device, (kbps.get(device) ?? 0) + bps / 1000);
	}
	for (const device of unknown) kbps.delete(device);
	for (const [device, value] of kbps) kbps.set(device, Math.round(value));
	return kbps;
}
