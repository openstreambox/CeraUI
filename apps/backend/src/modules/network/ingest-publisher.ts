/*
  IS A CAMERA OR ENCODER PUBLISHING TO THE NETWORK INPUT?

  The gateway (MediaMTX, `ceralive-rtmp-gateway.service`) relays one path,
  `publish/live`, over RTMP and SRT. Its own log says when a publisher takes the
  path and when that connection closes, so this module reads the gateway's
  journal and keeps one answer: is a publisher on the path now, and since when.
  The time of the log line that started a publisher session names that session,
  so a caller can act once per return of the camera, and the name stays the same
  when the log is read again from the tail.

  The answer is only what the log shows. A publisher taking the path, or a
  reader being served from it, says one is there; the publisher's connection
  closing, a reader turned away for want of a stream, or the gateway starting
  or stopping says none is. Until one of those was read the answer is unknown.

  A MISSING LINE PROVES NOTHING. journald drops a unit's lines once it logged
  more than its rate limit allows (the image ships 2000 lines per 30 s), and
  says so only afterwards ("Suppressed N messages from ..."). A reader that
  finds the path empty and retries many times a second gets the gateway there
  within seconds. So the watch counts the lines it reads: from FLOOD_LINES in
  FLOOD_WINDOW_MS on, and after every suppression notice, the log may have lost
  lines, and the answer is unknown until a line read after that says where the
  publisher is. "Gone" needs a line from after the doubt; "there" may come from
  a line read during it, because that line itself was not lost.

  The image ships the gateway with its HTTP API off (`api: false`), and the
  engine already listens on the API's default loopback port, so the log is the
  signal every shipped image has. `publisher()` is the one place that answer
  comes from: a later exact source (a gateway hook, its metrics) replaces this
  module without touching its callers. Lines it does not know change nothing.

  Reads are bounded: one `journalctl` per poll, by cursor, with a timeout and a
  byte cap. The first read of a watch takes the tail of this boot's gateway log
  (enough lines to see a flood) to learn the current state; a read that fails
  or overflows forgets the cursor and the answer, so the next read starts again
  from the tail. A gateway that starts or stops ends any publisher it had.
*/

import { run as defaultRun } from "../../helpers/run.ts";
import { RTMP_GATEWAY_UNIT, RTMP_INGEST_PATH } from "./network-ingest.ts";

export type IngestProtocol = "rtmp" | "srt";

export type GatewayLogEvent =
	| {
			readonly kind: "publishing";
			readonly protocol: IngestProtocol;
			readonly conn: string;
	  }
	| { readonly kind: "available" }
	/** A new publisher takes the path over: the gateway closes the one it had. */
	| { readonly kind: "replaced" }
	| { readonly kind: "closed"; readonly conn: string }
	/** A reader was served from the path: something publishes to it. */
	| { readonly kind: "reading" }
	/** A reader was turned away: nothing publishes to the path. */
	| { readonly kind: "no_stream" }
	| { readonly kind: "gateway_restarted" }
	/** journald says it dropped lines of the gateway's: the log has holes. */
	| { readonly kind: "suppressed" };

// Every pattern matches a whole line from its start. A client chooses text the
// gateway repeats after "closed: " (an SRT stream id it refuses, say), and a
// pattern that matched anywhere in the line would read that text as an event.
const PATH = RTMP_INGEST_PATH.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const STAMP = "^\\d{4}/\\d\\d/\\d\\d \\d\\d:\\d\\d:\\d\\d INF ";
// The peer's address: `192.0.2.1:5000`, or `[2001:db8::1]:5000`.
const CONN = "\\[conn (\\[[0-9A-Fa-f:.%]+\\]:\\d+|[^\\]\\s]+)\\]";
const PUBLISHING_RE = new RegExp(
	`${STAMP}\\[(RTMP|SRT)\\] ${CONN} is publishing to path '${PATH}'(?:, .*)?$`,
);
const CLOSED_RE = new RegExp(
	`${STAMP}\\[(?:RTMP|SRT)\\] ${CONN} closed: (.*)$`,
);
const NO_STREAM = `no stream is available on path '${RTMP_INGEST_PATH}'`;
const READING_RE = new RegExp(
	`${STAMP}\\[(?:RTMP|SRT)\\] ${CONN} is reading from path '${PATH}'(?:, .*)?$`,
);
const AVAILABLE_RE = new RegExp(
	`${STAMP}\\[path ${PATH}\\] stream is available(?: and online)?(?:, .*)?$`,
);
const REPLACED_RE = new RegExp(
	`${STAMP}\\[path ${PATH}\\] closing existing publisher$`,
);
// The gateway's start banner, and systemd's own lines for the unit.
const GATEWAY_START_RE = new RegExp(`${STAMP}MediaMTX v\\d`);
const UNIT = RTMP_GATEWAY_UNIT.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const UNIT_STOP_RE = new RegExp(
	`^(?:Stopping|Stopped|Started) ${UNIT}(?: - .*)?\\.$|^${UNIT}: (?:Main process exited|Failed with result)\\b`,
);

// journald's own notice, logged for the unit after it dropped lines.
const SUPPRESSED_RE = new RegExp(`^Suppressed \\d+ messages? from ${UNIT}$`);

/** One gateway log line, or `undefined` for a line that changes nothing. */
export function parseGatewayLogLine(
	message: string,
): GatewayLogEvent | undefined {
	const publishing = PUBLISHING_RE.exec(message);
	if (publishing) {
		return {
			kind: "publishing",
			protocol: publishing[1] === "SRT" ? "srt" : "rtmp",
			conn: publishing[2] ?? "",
		};
	}
	if (AVAILABLE_RE.test(message)) return { kind: "available" };
	if (REPLACED_RE.test(message)) return { kind: "replaced" };
	if (READING_RE.test(message)) return { kind: "reading" };
	const closed = CLOSED_RE.exec(message);
	if (closed) {
		return closed[2] === NO_STREAM
			? { kind: "no_stream" }
			: { kind: "closed", conn: closed[1] ?? "" };
	}
	if (GATEWAY_START_RE.test(message) || UNIT_STOP_RE.test(message))
		return { kind: "gateway_restarted" };
	if (SUPPRESSED_RE.test(message)) return { kind: "suppressed" };
	return undefined;
}

/** What the watch knows about the publisher. */
export type IngestPublisher = {
	/** `undefined` until the log showed one way or the other. */
	readonly present: boolean | undefined;
	readonly protocol?: IngestProtocol;
	/**
	 * Wall-clock ms of the log line that started the current publisher session,
	 * which names the session. Absent when the log only shows that a publisher
	 * is there, not when it came.
	 */
	readonly since?: number;
	/**
	 * With `present: undefined`: the log may have lost lines, so it cannot say
	 * whether a publisher is there.
	 */
	readonly lossy?: true;
};

type State = {
	present: boolean | undefined;
	conn: string | undefined;
	protocol: IngestProtocol | undefined;
	since: number | undefined;
	/**
	 * The connection the gateway is closing for a new publisher, and when it
	 * said so. That close can be logged after the new publisher took the path,
	 * under the same address when the encoder reuses its port.
	 */
	replaced: { conn: string | undefined; at: number } | undefined;
};

/** How long after "closing existing publisher" a close is still the old one's. */
export const REPLACED_CLOSE_MS = 5_000;

/** Applies one event at wall-clock `at` (ms). */
export function applyGatewayLogEvent(
	state: State,
	event: GatewayLogEvent,
	at: number,
): void {
	switch (event.kind) {
		case "publishing":
			// "Stream is available" comes first, without the connection: the same
			// publisher, not a second one.
			if (
				state.present !== true ||
				(state.conn !== undefined && state.conn !== event.conn)
			)
				state.since = at;
			state.present = true;
			state.conn = event.conn;
			state.protocol = event.protocol;
			return;
		case "available":
			// Logged next to "is publishing"; on its own it still means a publisher.
			if (state.present !== true) {
				state.since = at;
				state.conn = undefined;
			}
			state.present = true;
			return;
		case "replaced": {
			// The next publisher is a new session, whatever its address.
			const conn = state.conn;
			gone(state);
			state.replaced = { conn, at };
			return;
		}
		case "reading":
			// A publisher from before the lines read: there, but not dated.
			if (state.present !== true) {
				state.present = true;
				state.conn = undefined;
				state.protocol = undefined;
				state.since = undefined;
			}
			return;
		case "closed": {
			const replaced = state.replaced;
			if (
				replaced !== undefined &&
				at - replaced.at <= REPLACED_CLOSE_MS &&
				(replaced.conn === undefined || replaced.conn === event.conn)
			) {
				// The publisher the gateway closed for the new one.
				state.replaced = undefined;
				return;
			}
			if (state.present === true && state.conn === event.conn) gone(state);
			return;
		}
		case "no_stream":
			// Only the publisher's own close ends a publisher the log named: a
			// reader turned away in the same instant can be logged after it.
			if (!(state.present === true && state.conn !== undefined)) gone(state);
			return;
		case "gateway_restarted":
			gone(state);
			return;
		case "suppressed":
			// What it means for the answer is the watch's business.
			return;
		default:
			event satisfies never;
	}
}

function gone(state: State): void {
	state.present = false;
	state.conn = undefined;
	state.since = undefined;
	state.replaced = undefined;
}

export type JournalEntry = {
	readonly message: string;
	readonly cursor: string;
	/** Wall-clock ms. */
	readonly at: number;
};

export type IngestPublisherWatchDeps = {
	/**
	 * Gateway journal entries after `cursor`, or the tail of this boot's when
	 * there is none. Rejects on any failure.
	 */
	readonly read: (cursor: string | undefined) => Promise<JournalEntry[]>;
	readonly log?: (event: string, meta: Record<string, unknown>) => void;
};

/**
 * From this many gateway lines in FLOOD_WINDOW_MS on, journald may be dropping
 * lines: below the smallest limit an image ships (2000 per 30 s), above what
 * one stop of an engine that found the input empty writes.
 */
export const FLOOD_LINES = 1_500;
export const FLOOD_WINDOW_MS = 30_000;
/** How many lines of this boot a fresh watch reads: enough to see a flood. */
export const SEED_LINES = FLOOD_LINES + 100;
export const READ_TIMEOUT_MS = 1_500;
export const READ_MAX_BYTES = 1024 * 1024;

export function createIngestPublisherWatch(deps: IngestPublisherWatchDeps) {
	const state: State = {
		present: undefined,
		conn: undefined,
		protocol: undefined,
		since: undefined,
		replaced: undefined,
	};
	let cursor: string | undefined;
	/** A read succeeded since the last forget: later changes are news. */
	let seeded = false;
	let reading: Promise<void> | undefined;
	/** When the gateway's recent lines were logged, for the flood count. */
	let recent: number[] = [];
	/** Lines logged after this may be missing; `-Infinity` when none are. */
	let doubtAt = Number.NEGATIVE_INFINITY;
	/** The last line that said a publisher is there, and that none is. */
	let thereAt: number | undefined;
	let goneAt: number | undefined;
	let doubted = false;

	const forget = () => {
		cursor = undefined;
		seeded = false;
		state.present = undefined;
		state.conn = undefined;
		state.protocol = undefined;
		state.since = undefined;
		state.replaced = undefined;
		recent = [];
		doubtAt = Number.NEGATIVE_INFINITY;
		thereAt = undefined;
		goneAt = undefined;
		doubted = false;
	};

	/** Does the log, as far as it can be trusted, say where the publisher is? */
	const known = (): boolean =>
		state.present === true
			? thereAt !== undefined && thereAt >= doubtAt
			: state.present === false
				? goneAt !== undefined && goneAt > doubtAt
				: false;

	const readOnce = async () => {
		let entries: JournalEntry[];
		try {
			entries = await deps.read(cursor);
		} catch (error) {
			if (seeded)
				deps.log?.("gateway log unreadable", { error: String(error) });
			forget();
			return;
		}
		const before = known() ? state.present : undefined;
		for (const entry of entries) {
			recent.push(entry.at);
			const event = parseGatewayLogLine(entry.message);
			if (event?.kind === "suppressed") {
				doubtAt = Math.max(doubtAt, entry.at);
			} else if (event !== undefined) {
				const was = state.present;
				const since = state.since;
				applyGatewayLogEvent(state, event, entry.at);
				// Only a line that says where the publisher is dates the answer.
				if (state.present === true) {
					if (
						event.kind === "publishing" ||
						event.kind === "available" ||
						event.kind === "reading"
					)
						thereAt = entry.at;
				} else if (
					state.present === false &&
					(was !== false || since !== state.since || event.kind === "no_stream")
				)
					goneAt = entry.at;
			}
			cursor = entry.cursor;
		}
		const last = entries.at(-1)?.at;
		if (last !== undefined) {
			recent = recent.filter((at) => at > last - FLOOD_WINDOW_MS);
			if (recent.length >= FLOOD_LINES) doubtAt = Math.max(doubtAt, last);
		}
		const after = known() ? state.present : undefined;
		const doubt = Number.isFinite(doubtAt) && !known();
		if (seeded && doubt && !doubted)
			deps.log?.("gateway log may have lost lines", { lines: recent.length });
		doubted = doubt;
		if (seeded && before !== after && after !== undefined)
			deps.log?.(after ? "publisher back" : "publisher gone", {
				protocol: state.protocol,
			});
		seeded = true;
	};

	return {
		/** Reads what the gateway logged since the last poll. Never rejects. */
		poll(): Promise<void> {
			reading ??= readOnce().finally(() => {
				reading = undefined;
			});
			return reading;
		},
		/** The one answer: is a publisher on the path, and since when. */
		publisher(): IngestPublisher {
			if (!known())
				return {
					present: undefined,
					...(Number.isFinite(doubtAt) ? { lossy: true as const } : {}),
				};
			return {
				present: state.present,
				...(state.protocol !== undefined ? { protocol: state.protocol } : {}),
				...(state.since !== undefined ? { since: state.since } : {}),
			};
		},
		/** Stop watching: the next poll learns the state again from the tail. */
		forget,
	};
}

export type IngestPublisherWatch = ReturnType<
	typeof createIngestPublisherWatch
>;

/** Parses `journalctl -o json` output; skips lines it cannot read. */
export function parseJournalJson(text: string): JournalEntry[] {
	const entries: JournalEntry[] = [];
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const cursor = record.__CURSOR;
		const message = record.MESSAGE;
		const realtime = Number(record.__REALTIME_TIMESTAMP);
		if (typeof cursor !== "string") continue;
		entries.push({
			cursor,
			// Binary messages come as byte arrays: nothing this module reads.
			message: typeof message === "string" ? message : "",
			at: Number.isFinite(realtime) ? Math.floor(realtime / 1000) : 0,
		});
	}
	return entries;
}

/** The production read: argv only, bounded in time and bytes. */
export async function readGatewayJournal(
	cursor: string | undefined,
	run: typeof defaultRun = defaultRun,
): Promise<JournalEntry[]> {
	const where =
		cursor === undefined
			? ["-b", "-n", String(SEED_LINES)]
			: ["--after-cursor", cursor];
	const text = await run(
		"journalctl",
		[
			"-u",
			RTMP_GATEWAY_UNIT,
			...where,
			"-o",
			"json",
			"--output-fields=MESSAGE",
			"--no-pager",
		],
		{ timeout: READ_TIMEOUT_MS, maxBuffer: READ_MAX_BYTES, quiet: true },
	);
	return parseJournalJson(text);
}
