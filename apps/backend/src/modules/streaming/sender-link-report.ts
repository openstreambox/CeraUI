/*
  WHICH LINKS THE SENDER HOLDS REGISTERED.

  The live bond's carrier rule (`streamloop/srtla-ip-preparation.ts`) lets a
  Wi-Fi radio that lost its access point leave the list only while another
  link is registered with the receiver. That is the sender's knowledge, and the
  telemetry rows the UI gets do not carry it: they keep the stats file's
  frozen shape. This record holds the per-link part of the sender's own
  `stats` push (the control socket's subscription), one entry per sender link
  with the interface and source address it names.

  What a link's entry says, and no more than that:
    - `connected`: its registration with the receiver completed on the socket
      the sender holds for it now;
    - not `timedOut`: something arrived on it within the sender's connection
      timeout (CeraUI starts the sender with 15 s). A registered link whose
      path died less than that long ago still reads as registered;
    - `stallGated`: the sender's stall gate holds it out of the payload
      rotation. Absent when the sender does not report the flag;
    - `payloadGate`: a newer sender's routing view of the link's own payload.
      Anything but `open` holds the link out. Absent on senders without it,
      and then it is no input.
  None of this says the receiver would get media over the link.

  A report is evidence only while it is fresh: at most
  SENDER_LINK_REPORT_FRESH_MS since this process received it, on the clock the
  bond's row ages use. Pushes come once a second, so the bound allows one to
  go missing. Anything older, and every state without a report (a sender on
  the stats-file poll only, a dropped subscription, a stopped stream), is
  "unknown": the caller keeps what it has.

  The receipt time is not the time the sender sampled the report; the sender
  does not date its pushes on a clock this process can compare. The caller
  allows for that where it matters (a link that was just listed again).

  A list entry is matched to exactly one report link that names its interface
  and its link id and carries its address. A link that names no interface, and
  an address two links share on one interface, vouch for nothing. The link id
  matters because the sender opens a new socket when another device takes over
  an interface name and address: a report that still names the previous
  device's id describes the socket that is gone.
*/
import type { AppliedBindMap, SenderStats } from "@ceraui/srtla-send/control";

import { bondRowClock } from "./bond-row-age.ts";

/** A report older than this since its receipt is no evidence. */
export const SENDER_LINK_REPORT_FRESH_MS = 2_500;

export type SenderLinkState = Readonly<{
	iface: string | undefined;
	/** The identity the bind map gave the link; absent on an unmapped one. */
	linkId?: string | undefined;
	boundIfindex?: string | undefined;
	birthMap?: string | undefined;
	ip: string | undefined;
	connected: boolean;
	timedOut: boolean;
	stallGated: boolean | undefined;
	payloadGate?: "open" | "pulled" | "latched" | undefined;
}>;

export type SenderLinkReport = Readonly<{
	/** When this process received it (`bondRowClock`, monotonic ms). */
	receivedAt: number;
	appliedBindMap?: AppliedBindMap | null | undefined;
	links: readonly SenderLinkState[];
}>;

/** What a fresh report shows for one list entry; only `registered` is a claim. */
export type SenderLinkVerdict =
	| "registered"
	| "no-sender-report"
	| "stale-sender-report"
	| "not-in-sender-report"
	| "not-registered"
	| "timed-out"
	| "stall-gated"
	| "stall-state-unknown"
	| "payload-gated";

let latest: SenderLinkReport | undefined;

/**
 * Adopt the sender's newest `stats` push, or forget the last one: a telemetry
 * tick without link states (`undefined`) and a lost source (`null`) both leave
 * no report behind.
 */
export function noteSenderLinkReport(
	stats: Pick<SenderStats, "links" | "applied_bind_map"> | null | undefined,
): void {
	latest = stats
		? {
				receivedAt: bondRowClock(),
				...(stats.applied_bind_map === undefined
					? {}
					: { appliedBindMap: stats.applied_bind_map }),
				links: stats.links.map((link) => ({
					iface: link.iface,
					linkId: link.link_id,
					...(stats.applied_bind_map == null ||
					link.bind_observation === undefined
						? {}
						: {
								boundIfindex: link.bind_observation.ifindex,
								birthMap: link.bind_observation.birth_map,
							}),
					ip: link.ip,
					connected: link.connected,
					timedOut: link.timed_out,
					stallGated: link.stall_gated,
					payloadGate: link.payload_gate,
				})),
			}
		: undefined;
}

/** The last report received, whatever its age. */
export function senderLinkReport(): SenderLinkReport | undefined {
	return latest;
}

export function resetSenderLinkReport(): void {
	latest = undefined;
}

/**
 * Is the link for `entry` registered and in the payload rotation, by a report
 * that is fresh at `now`? Every other answer names the first thing missing.
 */
export function senderLinkVerdict(
	entry: Readonly<{ iface: string; ip: string; linkId?: string | undefined }>,
	report: SenderLinkReport | undefined,
	now: number,
	socket?: {
		ifindex: string | undefined;
		minimumBirthMap: number | null | undefined;
	},
): SenderLinkVerdict {
	if (report === undefined) return "no-sender-report";
	const age = now - report.receivedAt;
	// A receipt from the future is a clock that cannot be trusted either.
	if (!(age >= 0 && age <= SENDER_LINK_REPORT_FRESH_MS))
		return "stale-sender-report";
	// The sender holds one socket per interface and address, so two links there
	// contradict each other whatever ids they name, and neither is believed.
	const matches = report.links.filter(
		(link) => link.iface === entry.iface && link.ip === entry.ip,
	);
	const link = matches.length === 1 ? matches[0] : undefined;
	if (
		link === undefined ||
		link.linkId !== entry.linkId ||
		(socket?.ifindex !== undefined && link.boundIfindex !== socket.ifindex)
	)
		return "not-in-sender-report";
	const minimum = socket?.minimumBirthMap;
	if (minimum !== undefined) {
		const birth = Number(link.birthMap);
		if (minimum === null || !Number.isSafeInteger(birth) || birth < minimum)
			return "not-in-sender-report";
	}
	if (!link.connected) return "not-registered";
	if (link.timedOut) return "timed-out";
	if (link.stallGated === undefined) return "stall-state-unknown";
	if (link.stallGated) return "stall-gated";
	if (link.payloadGate !== undefined && link.payloadGate !== "open")
		return "payload-gated";
	return "registered";
}
