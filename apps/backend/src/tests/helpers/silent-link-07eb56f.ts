import type { SteerLink } from "../../modules/network/wifi-roaming/steer-receipt.ts";

/** Incarnation of the silent link, second by second. */
const INCARNATIONS = [
	1, 1, 1, 1, 1, 6, 8, 10, 12, 12, 12, 12, 12, 14, 14, 14, 14, 14, 16, 16, 16,
	16, 16, 18, 18, 18, 18, 18, 20, 20, 20,
];
export const SILENT_SECONDS = INCARNATIONS.length;

/**
 * A link that worked and then hears nothing for 30 s while its radio stays
 * associated, as srtla-send 07eb56f reports it once a second. The gate and the
 * timeout are the sender's own. The rebuild of its socket is not: the probe
 * that recorded this played it once a second, as the sender's housekeeping
 * does.
 */
export function silentLink(
	iface: string,
	second: number,
): Omit<SteerLink, "ip" | "gateAgeMs"> & { iface: string } {
	const incarnation = INCARNATIONS[second];
	if (incarnation === undefined) throw new Error("past the recording");
	const held = second > 0 && second < 5;
	const counted = second < 5 ? 40 : 0;
	return {
		iface,
		incarnation,
		connected: second < 5,
		sent: counted,
		acked: counted,
		settled: counted,
		ackAgeMs: second < 5 ? 50 + second * 1000 : null,
		gate: held ? "pulled" : "open",
		gateReason: held ? "silence" : null,
	};
}
