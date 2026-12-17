import {
	type LendingLinkState,
	type LendingModem,
	type LendingModemState,
	type LendingStream,
	lendingLinkStateSchema,
	lendingModemStateSchema,
	normaliseLendingStream,
} from "@ceraui/rpc/schemas";
import { z } from "zod";

/** The service itself calls a link unanswered after this long without a reply. */
const UNANSWERED_S = 10;
/** After this long without another attempt the stream has stopped trying. */
const GIVEN_UP_S = 30;
/** The service logs in again 5 to 15 s after a stream has dropped a link. */
const LOGIN_GAP_S = 20;
/** Settings asks every 30 s. Not asked for longer, nothing is known in between. */
const LOOK_GAP_S = 45;

const optionalText = z.string().nullable().catch(null);
const rate = z.number().nonnegative().optional().catch(undefined);
/** When something last happened; null if never, or if the report lacks it. */
const moment = z.number().nullable().catch(null);

/** Leaves out what it cannot read, so one odd entry does not hide the others. */
const listOf = <Item extends z.ZodType>(item: Item) =>
	z.array(z.unknown()).transform((entries) =>
		entries.flatMap((entry): z.output<Item>[] => {
			const read = item.safeParse(entry);
			return read.success ? [read.data] : [];
		}),
	);

/** Where a device sits, from the name the settings use for it. */
export const portOf = (name: string) => name.split("@")[0] ?? name;

/**
 * `name` is what the settings call it. A phone's also holds its model, so that
 * another device in that port is not taken for it.
 */
const device = {
	name: z.string().min(1),
	port: optionalText,
	interface: optionalText,
	label: optionalText,
};
const described = <
	Device extends { name: string; port: string | null; label: string | null },
>(
	entry: Device,
) => ({
	...entry,
	port: entry.port ?? portOf(entry.name),
	// The service's word for a device that it knows nothing about.
	label: entry.label === "modem" ? null : entry.label,
});

// Anything the service adds or renames must not take the whole page down.
export const lendingReportSchema = z.object({
	updated: z.number(),
	state: z.enum(["off", "error", "paused", "waiting", "lending"]),
	message: optionalText,
	streams: listOf(
		z.object({ address: z.string(), problem: optionalText }),
	).catch([]),
	modems: listOf(
		z
			.object({
				...device,
				state: lendingModemStateSchema.catch("unknown"),
				last_reply: moment,
				up_kbps: rate,
				down_kbps: rate,
				links: listOf(
					z.object({
						stream: z.string(),
						state: lendingLinkStateSchema.catch("unknown"),
						connected_since: moment,
						last_sent: moment,
						last_reply: moment,
					}),
				).catch([]),
			})
			.transform(described),
	).catch([]),
});
export type LendingReport = z.infer<typeof lendingReportSchema>;
type ReportedModem = LendingReport["modems"][number];
type ReportedLink = ReportedModem["links"][number];

/** What the service could lend. `in_all: false`: only when it is named. */
export const lendableSchema = listOf(
	z
		.object({
			...device,
			in_all: z.boolean().catch(true),
		})
		.transform(described),
);
export type Lendable = z.infer<typeof lendableSchema>;

/** Most telling first: what a stream gets from its best modem. */
const LINK_RANK: readonly LendingLinkState[] = [
	"carrying",
	"standby",
	"no-reply",
	"connected",
	"wrong-password",
	"connecting",
	"unknown",
];
const MODEM_RANK: readonly LendingModemState[] = [
	...LINK_RANK.filter((state) => state !== "unknown"),
	"no-route",
	"no-address",
	"absent",
	"unknown",
];

/** `carrying` and `standby` claim a working way back: not without a reply. */
function proven<State extends LendingModemState>(row: {
	state: State;
	last_reply: number | null;
}): State | "unknown" {
	return (row.state === "carrying" || row.state === "standby") &&
		row.last_reply === null
		? "unknown"
		: row.state;
}

/**
 * Whether the stream's latest attempts through this link went unanswered. Until
 * a stream is live its sender gives up and logs the link out every 40 s or so;
 * that new login says nothing new, and neither does sending on it. Only a reply
 * does, or an end to the attempts. `before`: whether that was so a moment ago.
 */
function unanswered(
	link: ReportedLink,
	updated: number,
	before: boolean,
): boolean {
	const { last_sent: sent, last_reply: reply, connected_since: since } = link;
	if (sent === null || updated - sent > GIVEN_UP_S) return false;
	if (reply !== null && sent - reply < UNANSWERED_S) return false;
	if (link.state === "connecting") return true;
	// Something sent since this login is the service's own to judge at first.
	return (
		link.state === "connected" &&
		(before ||
			updated - sent >= UNANSWERED_S ||
			(since !== null && sent < since))
	);
}

interface Seen {
	modems: LendingModem[];
	streams: LendingStream[];
}

/**
 * Turns the service's reports into what the page shows. It remembers how long
 * each login has brought nothing, across the logouts in between: a stream that
 * reaches nothing drops its link and starts again before anybody could tell.
 */
export class LendingLinks {
	/** `out`: when the link was first seen logged out since. */
	private silent = new Map<string, { since: number; out?: number }>();
	private unanswered = new Set<string>();
	private looked = 0;

	forget() {
		this.silent.clear();
		this.unanswered.clear();
	}

	read(report: LendingReport): Seen {
		const { updated } = report;
		if (updated - this.looked > LOOK_GAP_S) this.forget();
		this.looked = updated;
		const silent: typeof this.silent = new Map();
		const noReply: typeof this.unanswered = new Set();
		const best = new Map<string, LendingModem>();
		const states = new Map<string, LendingLinkState[]>();

		for (const modem of report.modems) {
			const links: LendingLinkState[] = [];
			const since: number[] = [];
			for (const link of modem.links) {
				const key = JSON.stringify([modem.name, modem.interface, link.stream]);
				let state = unanswered(link, updated, this.unanswered.has(key))
					? "no-reply"
					: proven(link);
				const before = this.silent.get(key);
				if (state === "no-reply") {
					noReply.add(key);
				} else if (state === "connected") {
					const login = link.connected_since ?? updated;
					const held =
						before && login - (before.out ?? login) <= LOGIN_GAP_S
							? Math.min(before.since, login)
							: login;
					const entry = { since: Math.max(held, link.last_sent ?? held) };
					silent.set(key, entry);
					since.push(entry.since);
				} else if (state === "connecting" && before) {
					const { since: quiet, out = updated } = before;
					if (updated - out <= LOGIN_GAP_S) {
						state = "connected";
						silent.set(key, { since: quiet, out });
						since.push(quiet);
					}
				}
				links.push(state);
				states.set(link.stream, [...(states.get(link.stream) ?? []), state]);
			}

			const reported = proven(modem);
			const fromLinks = LINK_RANK.find((state) => links.includes(state));
			const state =
				fromLinks === undefined ||
				fromLinks === "unknown" ||
				["absent", "no-address", "no-route"].includes(reported)
					? reported
					: fromLinks;
			const other = best.get(modem.name)?.state;
			// One device can bring two interfaces; the better one speaks for it.
			if (
				other !== undefined &&
				MODEM_RANK.indexOf(other) <= MODEM_RANK.indexOf(state)
			)
				continue;
			best.set(modem.name, {
				name: modem.name,
				port: modem.port,
				interface: modem.interface,
				label: modem.label,
				absent: state === "absent",
				state,
				...(state === "connected" && since.length > 0
					? {
							silent_seconds: Math.max(
								0,
								Math.round(updated - Math.min(...since)),
							),
						}
					: {}),
				up_kbps: modem.up_kbps,
				down_kbps: modem.down_kbps,
			});
		}
		this.silent = silent;
		this.unanswered = noReply;

		return {
			modems: [...best.values()],
			streams: report.streams.map(({ address, problem }) => {
				const state = LINK_RANK.find((candidate) =>
					states.get(address)?.includes(candidate),
				);
				return {
					address: normaliseLendingStream(address) ?? address,
					...(state === undefined ? {} : { state }),
					no_local_route: problem === "no-local-route",
				};
			}),
		};
	}
}
