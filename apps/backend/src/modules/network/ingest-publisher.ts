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
  lines, and the answer is unknown until a line after that says where the
  publisher is. Lines are ordered by the place they were read at, not by their
  clock time, so two of the same millisecond still have a before and an after.
  After such a doubt a reader turned away also ends a publisher the log had
  named: the close of that publisher may be among the lines lost.

  ONLY THE GATEWAY'S OWN WORDS COUNT. The gateway repeats text a client sent
  (an SRT stream id it refuses, say) on its standard output, and journald makes
  one record of every line of it. A stream id with a line break in it therefore
  becomes a record of its own, which can look exactly like a line the gateway
  wrote. So a gateway line is read only from a record that came from the
  unit's standard output, journald's and systemd's own lines only from records
  that did not, and every gateway line is matched whole against the shapes the
  gateway writes. A record that is not one of those shapes may end in client
  text, so the records of the next QUARANTINE_MS are not read at all and count
  as lines lost. A line that starts with a level of its own (`<3>`) is such a
  record too: the gateway never writes one, journald files it under that
  level, and it limits each level apart, so the line could outlast the
  dropped start of the text it belongs to without any notice.

  The image ships the gateway with its HTTP API off (`api: false`), and the
  engine already listens on the API's default loopback port, so the log is the
  signal every shipped image has. `publisher()` is the one place that answer
  comes from: a later exact source (a gateway hook, its metrics) replaces this
  module without touching its callers. Lines it does not know change nothing.

  Reads are bounded: one `journalctl` per poll, by cursor, with a timeout and a
  byte cap. The first read of a watch takes the tail of this boot's gateway log
  (enough lines to see a flood) to learn the current state; a read that fails
  or overflows forgets the cursor and the answer, so the next read starts again
  from the tail, and what it would have shown counts as lost lines: the answer
  is "cannot say" until a later line says where the publisher is. A gateway that starts or stops ends any publisher it had.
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

// Every pattern matches a whole line, from its start to its end, and leaves no
// room for text a client chose: see ONLY THE GATEWAY'S OWN WORDS COUNT above.
const PATH = RTMP_INGEST_PATH.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const DATE = "^\\d{4}/\\d\\d/\\d\\d \\d\\d:\\d\\d:\\d\\d ";
const STAMP = `${DATE}INF `;
// The peer's address: `192.0.2.1:5000`, or `[2001:db8::1]:5000`.
const ADDR = "(?:\\[[0-9A-Za-z:.%_-]+\\]:\\d+|\\d+\\.\\d+\\.\\d+\\.\\d+:\\d+)";
const CONN = `\\[conn (${ADDR})\\]`;
// The gateway's own list of what a stream carries: `2 tracks (H264, Opus)`.
const TRACKS = "\\d+ tracks? \\([A-Za-z0-9 .,/_+-]+\\)";
const PUBLISHING_RE = new RegExp(
	`${STAMP}\\[(RTMP|SRT)\\] ${CONN} is publishing to path '${PATH}'(?:, ${TRACKS})?$`,
);
const CLOSED_RE = new RegExp(
	`${STAMP}\\[(?:RTMP|SRT)\\] ${CONN} closed: (.*)$`,
);
const NO_STREAM = `no stream is available on path '${RTMP_INGEST_PATH}'`;
// How the gateway words a wrong or missing key: MediaMTX 1.19 the first way,
// 1.23 the second. Both are fixed texts, without the name or key sent.
const AUTH_FAILED =
	"(?:authentication failed|failed to authenticate): authentication failed";
// The reasons the gateway gives for a close that hold no text of a client's:
// its own words, and the operating system's error for a broken connection.
// Since 1.23 an RTMP publisher that stops is "stream unpublished", not "EOF",
// and an SRT publisher that sent nothing for ten seconds is "i/o timeout".
const CLOSE_REASON_RE = new RegExp(
	`^(?:EOF|terminated|stream unpublished|i/o timeout|${AUTH_FAILED}|(?:read|write) (?:tcp|udp)[46]? ${ADDR}->${ADDR}: [a-z/ :]+)$`,
);
const READING_RE = new RegExp(
	`${STAMP}\\[(?:RTMP|SRT)\\] ${CONN} is reading from path '${PATH}'(?:, ${TRACKS})?$`,
);
const AVAILABLE_RE = new RegExp(
	`${STAMP}\\[path ${PATH}\\] stream is available(?: and online)?(?:, ${TRACKS})?$`,
);
const REPLACED_RE = new RegExp(
	`${STAMP}\\[path ${PATH}\\] closing existing publisher$`,
);
// MediaMTX's startup and shutdown notices, and systemd's own lines for the unit.
const GATEWAY_RESTART_RE = new RegExp(
	`${STAMP}(?:MediaMTX v\\d[0-9A-Za-z.+-]*(?:, linux, (?:amd64|arm64))?|shutting down gracefully)$`,
);
const UNIT = RTMP_GATEWAY_UNIT.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const UNIT_STOP_RE = new RegExp(
	`^(?:Stopping|Stopped|Started) ${UNIT}(?: - .*)?\\.$|^${UNIT}: (?:Main process exited|Failed with result)\\b`,
);

// journald's own notice, logged for the unit after it dropped lines.
const SUPPRESSED_RE = new RegExp(`^Suppressed \\d+ messages? from ${UNIT}$`);

// Lines that say nothing about the publisher and are all the gateway's own: a
// connection opening, a track it does not relay, and lifecycle details.
const LISTEN_ADDR = `(?:${ADDR}|:\\d+)`;
const PLAIN_RES = [
	new RegExp(`${STAMP}\\[(?:RTMP|SRT)\\] ${CONN} opened$`),
	new RegExp(
		`${DATE}WAR \\[(?:RTMP|SRT)\\] ${CONN} skipping track \\d+ \\([A-Za-z0-9 .,/_+-]+\\)$`,
	),
	new RegExp(`${DATE}WAR \\[(?:RTMP|SRT)\\] ${CONN} ${AUTH_FAILED}$`),
	new RegExp(`${STAMP}configuration loaded from [\\w./-]+$`),
	new RegExp(
		`${STAMP}\\[[A-Za-z]+\\] listener opened on [0-9A-Za-z:.,()/\\[\\] -]+$`,
	),
	new RegExp(
		`${STAMP}\\[RTMP\\] started with listener on ${LISTEN_ADDR} \\(TCP/RTMP\\)$`,
	),
	new RegExp(
		`${STAMP}\\[SRT\\] started with listener on ${LISTEN_ADDR} \\(UDP/SRT\\)$`,
	),
	new RegExp(
		`${STAMP}(?:\\[(?:RTMP|SRT)\\] closing|waiting for running hooks)$`,
	),
];

export type GatewayLogLine = {
	/** What the line says about the publisher, if anything. */
	readonly event?: GatewayLogEvent;
	/**
	 * The whole line is the gateway's (or journald's, or systemd's) own. One
	 * that is not may end in text a client sent, and so may the records after it.
	 */
	readonly whole: boolean;
};

/**
 * One journal record of the gateway unit. `stdout` says where it came from:
 * the gateway's standard output, or journald and systemd themselves.
 */
export function readGatewayLogLine(
	message: string,
	stdout: boolean,
): GatewayLogLine {
	if (!stdout) {
		// Nothing a client sends reaches these records.
		if (UNIT_STOP_RE.test(message))
			return { event: { kind: "gateway_restarted" }, whole: true };
		if (SUPPRESSED_RE.test(message))
			return { event: { kind: "suppressed" }, whole: true };
		return { whole: true };
	}
	const publishing = PUBLISHING_RE.exec(message);
	if (publishing) {
		return {
			event: {
				kind: "publishing",
				protocol: publishing[1] === "SRT" ? "srt" : "rtmp",
				conn: publishing[2] ?? "",
			},
			whole: true,
		};
	}
	if (AVAILABLE_RE.test(message))
		return { event: { kind: "available" }, whole: true };
	if (REPLACED_RE.test(message))
		return { event: { kind: "replaced" }, whole: true };
	if (READING_RE.test(message))
		return { event: { kind: "reading" }, whole: true };
	const closed = CLOSED_RE.exec(message);
	if (closed) {
		const reason = closed[2] ?? "";
		if (reason === NO_STREAM)
			return { event: { kind: "no_stream" }, whole: true };
		// The start of the line is the gateway's, so the close is real whatever
		// reason follows; a reason it does not know may be a client's text.
		return {
			event: { kind: "closed", conn: closed[1] ?? "" },
			whole: CLOSE_REASON_RE.test(reason),
		};
	}
	if (GATEWAY_RESTART_RE.test(message))
		return { event: { kind: "gateway_restarted" }, whole: true };
	return { whole: PLAIN_RES.some((re) => re.test(message)) };
}

/** The event of one record, or `undefined` for one that changes nothing. */
export function parseGatewayLogLine(
	message: string,
	stdout = true,
): GatewayLogEvent | undefined {
	return readGatewayLogLine(message, stdout).event;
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
	/**
	 * With `lossy`: what the last line the log did show said. The publisher may
	 * have come or gone since, among the lines lost, so this is enough to word a
	 * message and never enough to act.
	 */
	readonly last?: boolean;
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

/**
 * Applies one event at wall-clock `at` (ms). `lostSince` says the log may have
 * lost lines since it last showed the publisher there.
 */
export function applyGatewayLogEvent(
	state: State,
	event: GatewayLogEvent,
	at: number,
	lostSince = false,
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
			// reader turned away in the same instant can be logged after it. Not
			// when that close may be among lines the log lost.
			if (lostSince || !(state.present === true && state.conn !== undefined))
				gone(state);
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
	/** Written by the gateway to its standard output, not by journald or systemd. */
	readonly stdout: boolean;
	/**
	 * A standard-output record filed under another level than the unit's
	 * output gets: the line named its own (`<3>` in front), which the gateway
	 * never does.
	 */
	readonly ownLevel?: boolean;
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
/**
 * After a record that is not wholly the gateway's, how long the records that
 * follow are left unread. The lines of one write reach the journal together.
 */
export const QUARANTINE_MS = 1_000;
/**
 * The level journald files a unit's standard output under (info, systemd's
 * default, which the gateway's unit keeps) unless a line names its own.
 */
const UNIT_OUTPUT_LEVEL = "6";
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
	let recentFrom = 0;
	/** The place of the record being read: one more for every record. */
	let seq = 0;
	/** Records up to this place may have lines missing among them. */
	let doubtSeq = Number.NEGATIVE_INFINITY;
	/** The last line that said a publisher is there, and that none is. */
	let thereSeq: number | undefined;
	let goneSeq: number | undefined;
	/** When the last record was logged that was not wholly the gateway's. */
	let strangeAt: number | undefined;
	let unread = 0;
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
		recentFrom = 0;
		seq = 0;
		doubtSeq = Number.NEGATIVE_INFINITY;
		thereSeq = undefined;
		goneSeq = undefined;
		strangeAt = undefined;
		unread = 0;
		doubted = false;
	};

	/**
	 * Does the log, as far as it can be trusted, say where the publisher is?
	 * "There" may be the very line a flood was noticed at, because that line
	 * itself was read; "gone" needs a line after the doubt.
	 */
	const known = (): boolean =>
		state.present === true
			? thereSeq !== undefined && thereSeq >= doubtSeq
			: state.present === false
				? goneSeq !== undefined && goneSeq > doubtSeq
				: false;

	/** Counts one line; true from FLOOD_LINES in FLOOD_WINDOW_MS on. */
	const flooding = (at: number): boolean => {
		recent.push(at);
		while (
			recentFrom < recent.length &&
			(recent[recentFrom] ?? at) <= at - FLOOD_WINDOW_MS
		)
			recentFrom++;
		if (recentFrom > 4 * FLOOD_LINES) {
			recent = recent.slice(recentFrom);
			recentFrom = 0;
		}
		return recent.length - recentFrom >= FLOOD_LINES;
	};

	const readOnce = async () => {
		let entries: JournalEntry[];
		const tail = cursor === undefined;
		try {
			entries = await deps.read(cursor);
		} catch (error) {
			if (seeded)
				deps.log?.("gateway log unreadable", { error: String(error) });
			forget();
			// What it would have shown is lost like any other lost line: the
			// answer is "cannot say" until a later line says where the
			// publisher is.
			doubtSeq = seq;
			return;
		}
		const before = known() ? state.present : undefined;
		// A tail cut off by its length can begin in the middle of what one write
		// logged: its first record is not known to be the start of a line.
		if (tail && entries.length >= SEED_LINES) strangeAt = entries[0]?.at;
		for (const entry of entries) {
			seq++;
			cursor = entry.cursor;
			if (flooding(entry.at)) doubtSeq = seq;
			const line: GatewayLogLine =
				entry.stdout && entry.ownLevel === true
					? { whole: false }
					: readGatewayLogLine(entry.message, entry.stdout);
			if (entry.stdout) {
				const held =
					strangeAt !== undefined &&
					Math.abs(entry.at - strangeAt) <= QUARANTINE_MS;
				if (!line.whole) strangeAt = entry.at;
				if (held) {
					// It may be a client's text: not read, and so a line lost.
					doubtSeq = seq;
					unread++;
					continue;
				}
			}
			const event = line.event;
			if (event === undefined) continue;
			if (event.kind === "suppressed") {
				doubtSeq = seq;
				// journald counts every record on its own, so what it dropped may
				// be the start of one write, and the first records it lets through
				// again that write's remaining lines: not known to be whole lines
				// of the gateway's. Its notice always comes before them.
				strangeAt = entry.at;
				continue;
			}
			const was = state.present;
			const since = state.since;
			applyGatewayLogEvent(
				state,
				event,
				entry.at,
				doubtSeq > (thereSeq ?? Number.NEGATIVE_INFINITY),
			);
			// Only a line that says where the publisher is dates the answer.
			if (state.present === true) {
				if (
					event.kind === "publishing" ||
					event.kind === "available" ||
					event.kind === "reading"
				)
					thereSeq = seq;
			} else if (
				state.present === false &&
				(was !== false || since !== state.since || event.kind === "no_stream")
			)
				goneSeq = seq;
		}
		const after = known() ? state.present : undefined;
		const doubt = Number.isFinite(doubtSeq) && !known();
		if (seeded && doubt && !doubted)
			deps.log?.("gateway log may have lost lines", {
				lines: recent.length - recentFrom,
				unread,
			});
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
			if (!known()) {
				if (!Number.isFinite(doubtSeq)) return { present: undefined };
				return {
					present: undefined,
					lossy: true,
					...(state.present !== undefined ? { last: state.present } : {}),
				};
			}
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
		// journald names where every record came from, and a client cannot.
		const stdout = record._TRANSPORT === "stdout";
		entries.push({
			cursor,
			// Binary messages come as byte arrays: nothing this module reads.
			message: typeof message === "string" ? message : "",
			at: Number.isFinite(realtime) ? Math.floor(realtime / 1000) : 0,
			stdout,
			...(stdout && record.PRIORITY !== UNIT_OUTPUT_LEVEL
				? { ownLevel: true }
				: {}),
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
			"--output-fields=MESSAGE,_TRANSPORT,PRIORITY",
			"--no-pager",
		],
		{ timeout: READ_TIMEOUT_MS, maxBuffer: READ_MAX_BYTES, quiet: true },
	);
	return parseJournalJson(text);
}
