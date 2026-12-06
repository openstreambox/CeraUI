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

  The image ships the gateway with its HTTP API off (`api: false`), and the
  engine already listens on the API's default loopback port, so the log is the
  signal every shipped image has. Lines it does not know change nothing.

  Reads are bounded: one `journalctl` per poll, by cursor, with a timeout and a
  byte cap. The first read of a watch takes the tail of this boot's gateway log
  to learn the current state; a read that fails or overflows forgets the cursor
  and the answer, so the next read starts again from the tail. A gateway that
  starts or stops ends any publisher it had.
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
	| { readonly kind: "unavailable" }
	| { readonly kind: "closed"; readonly conn: string }
	/** A reader was served from the path: something publishes to it. */
	| { readonly kind: "reading" }
	/** A reader was turned away: nothing publishes to the path. */
	| { readonly kind: "no_stream" }
	| { readonly kind: "gateway_restarted" };

const PATH = RTMP_INGEST_PATH.replace("/", "\\/");
const PUBLISHING_RE = new RegExp(
	`\\[(RTMP|SRT)\\] \\[conn ([^\\]]+)\\] is publishing to path '${PATH}'`,
);
const CLOSED_RE = /\[(?:RTMP|SRT)\] \[conn ([^\]]+)\] closed\b/;
const READING_RE = new RegExp(
	`\\[(?:RTMP|SRT)\\] \\[conn [^\\]]+\\] is reading from path '${PATH}'`,
);
const NO_STREAM_RE = new RegExp(
	`closed: no stream is available on path '${PATH}'`,
);
const AVAILABLE_RE = new RegExp(
	`\\[path ${PATH}\\] stream is available and online`,
);
const UNAVAILABLE_RE = new RegExp(`\\[path ${PATH}\\] stream is not available`);
// The gateway's start banner, and systemd's own lines for the unit.
const GATEWAY_START_RE = /\bINF MediaMTX v\d/;
const UNIT_STOP_RE =
	/^(?:Stopping |Stopped |Started )|Main process exited|Failed with result/;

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
	if (UNAVAILABLE_RE.test(message)) return { kind: "unavailable" };
	if (READING_RE.test(message)) return { kind: "reading" };
	if (NO_STREAM_RE.test(message)) return { kind: "no_stream" };
	const closed = CLOSED_RE.exec(message);
	if (closed) return { kind: "closed", conn: closed[1] ?? "" };
	if (GATEWAY_START_RE.test(message) || UNIT_STOP_RE.test(message))
		return { kind: "gateway_restarted" };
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
};

type State = {
	present: boolean | undefined;
	conn: string | undefined;
	protocol: IngestProtocol | undefined;
	since: number | undefined;
};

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
		case "reading":
			// A publisher from before the lines read: there, but not dated.
			if (state.present !== true) {
				state.present = true;
				state.conn = undefined;
				state.protocol = undefined;
				state.since = undefined;
			}
			return;
		case "closed":
			if (state.present === true && state.conn === event.conn) gone(state);
			return;
		case "no_stream":
			// Only the publisher's own close ends a publisher the log named: a
			// reader turned away in the same instant can be logged after it.
			if (!(state.present === true && state.conn !== undefined)) gone(state);
			return;
		case "unavailable":
		case "gateway_restarted":
			gone(state);
			return;
		default:
			event satisfies never;
	}
}

function gone(state: State): void {
	state.present = false;
	state.conn = undefined;
	state.since = undefined;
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

/** How many lines of this boot a fresh watch reads to learn the state. */
export const SEED_LINES = 200;
export const READ_TIMEOUT_MS = 1_500;
export const READ_MAX_BYTES = 512 * 1024;

export function createIngestPublisherWatch(deps: IngestPublisherWatchDeps) {
	const state: State = {
		present: undefined,
		conn: undefined,
		protocol: undefined,
		since: undefined,
	};
	let cursor: string | undefined;
	/** A read succeeded since the last forget: later changes are news. */
	let seeded = false;
	let reading: Promise<void> | undefined;

	const forget = () => {
		cursor = undefined;
		seeded = false;
		state.present = undefined;
		state.conn = undefined;
		state.protocol = undefined;
		state.since = undefined;
	};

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
		for (const entry of entries) {
			const event = parseGatewayLogLine(entry.message);
			if (event !== undefined) {
				const before = state.present;
				applyGatewayLogEvent(state, event, entry.at);
				if (seeded && before !== state.present)
					deps.log?.(state.present ? "publisher back" : "publisher gone", {
						protocol: state.protocol,
					});
			}
			cursor = entry.cursor;
		}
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
		publisher(): IngestPublisher {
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
