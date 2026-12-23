import { describe, expect, test } from "bun:test";

import {
	createIngestPublisherWatch,
	FLOOD_LINES,
	FLOOD_WINDOW_MS,
	type JournalEntry,
	parseGatewayLogLine,
	parseJournalJson,
	QUARANTINE_MS,
	readGatewayJournal,
	readGatewayLogLine,
	SEED_LINES,
} from "../modules/network/ingest-publisher.ts";

// The shapes MediaMTX v1.19.2 logs on the device, with documentation addresses.
const PUBLISHER = "192.0.2.32:42816";
const L = {
	opened: `2026/12/06 14:02:45 INF [RTMP] [conn ${PUBLISHER}] opened`,
	available:
		"2026/12/06 14:02:47 INF [path publish/live] stream is available and online, 2 tracks (H264, MPEG-4 Audio)",
	publishing: `2026/12/06 14:02:47 INF [RTMP] [conn ${PUBLISHER}] is publishing to path 'publish/live'`,
	reading:
		"2026/12/06 14:02:56 INF [RTMP] [conn 127.0.0.1:47976] is reading from path 'publish/live', 2 tracks (H264, MPEG-4 Audio)",
	readerNoStream:
		"2026/12/06 14:03:51 INF [RTMP] [conn 127.0.0.1:59870] closed: no stream is available on path 'publish/live'",
	readerClosed:
		"2026/12/06 14:03:50 INF [RTMP] [conn 127.0.0.1:47976] closed: terminated",
	publisherEof: `2026/12/06 14:03:50 INF [RTMP] [conn ${PUBLISHER}] closed: EOF`,
	publisherTimeout: `2026/12/06 14:06:52 INF [RTMP] [conn ${PUBLISHER}] closed: read tcp 192.0.2.152:1935->${PUBLISHER}: i/o timeout`,
	srtPublishing:
		"2026/12/06 15:17:50 INF [SRT] [conn 192.0.2.32:51000] is publishing to path 'publish/live', 2 tracks (H265, MPEG-4 Audio)",
	banner: "2026/12/06 13:00:00 INF MediaMTX v1.19.2",
	unitStopped:
		"Stopped ceralive-rtmp-gateway.service - CeraLive LAN ingest gateway.",
	unitFailed:
		"ceralive-rtmp-gateway.service: Main process exited, code=killed, status=9/KILL",
	availableAlways:
		"2026/12/06 14:02:47 INF [path publish/live] stream is available, 2 tracks (H264, MPEG-4 Audio)",
	replaced:
		"2026/12/06 15:18:20 INF [path publish/live] closing existing publisher",
	srtClosed:
		"2026/12/06 15:18:20 INF [SRT] [conn 192.0.2.32:51000] closed: terminated",
	ipv6Publishing:
		"2026/12/06 14:02:47 INF [RTMP] [conn [2001:db8::32]:42816] is publishing to path 'publish/live'",
	ipv6Closed:
		"2026/12/06 14:03:50 INF [RTMP] [conn [2001:db8::32]:42816] closed: EOF",
	// journald's own notice, as the device logged it under a reader's retries.
	suppressed: "Suppressed 609 messages from ceralive-rtmp-gateway.service",
};

// From the v1.19.2 Linux arm64 binary with RTMP and SRT enabled.
const gatewayStart = [
	"2026/12/12 17:10:25 INF MediaMTX v1.19.2, linux, arm64",
	"2026/12/12 17:10:25 INF configuration loaded from /etc/mediamtx.yml",
	"2026/12/12 17:10:25 INF [RTMP] started with listener on :1935 (TCP/RTMP)",
	"2026/12/12 17:10:25 INF [SRT] started with listener on :4001 (UDP/SRT)",
] as const;
const gatewayStop = [
	"2026/12/12 17:10:27 INF shutting down gracefully",
	"2026/12/12 17:10:27 INF [SRT] closing",
	"2026/12/12 17:10:27 INF [RTMP] closing",
	"2026/12/12 17:10:27 INF waiting for running hooks",
] as const;

describe("parseGatewayLogLine", () => {
	test("reads a publisher taking the path, over RTMP and SRT", () => {
		expect(parseGatewayLogLine(L.publishing)).toEqual({
			kind: "publishing",
			protocol: "rtmp",
			conn: PUBLISHER,
		});
		expect(parseGatewayLogLine(L.srtPublishing)).toEqual({
			kind: "publishing",
			protocol: "srt",
			conn: "192.0.2.32:51000",
		});
		expect(parseGatewayLogLine(L.available)).toEqual({ kind: "available" });
	});

	test("reads closes and gateway restarts", () => {
		expect(parseGatewayLogLine(L.publisherEof)).toEqual({
			kind: "closed",
			conn: PUBLISHER,
		});
		expect(parseGatewayLogLine(L.publisherTimeout)).toEqual({
			kind: "closed",
			conn: PUBLISHER,
		});
		expect(parseGatewayLogLine(L.banner)).toEqual({
			kind: "gateway_restarted",
		});
		expect(parseGatewayLogLine(L.unitStopped, false)).toEqual({
			kind: "gateway_restarted",
		});
		expect(parseGatewayLogLine(L.unitFailed, false)).toEqual({
			kind: "gateway_restarted",
		});
		// Another unit's lines are not the gateway's.
		expect(
			parseGatewayLogLine("Stopped cerastream.service - Stream engine.", false),
		).toBeUndefined();
	});

	test("recognizes complete MediaMTX lifecycle records", () => {
		for (const line of [
			gatewayStart[0],
			gatewayStart[0].replace("arm64", "amd64"),
			gatewayStop[0],
		]) {
			expect(readGatewayLogLine(line, true)).toEqual({
				event: { kind: "gateway_restarted" },
				whole: true,
			});
			expect(readGatewayLogLine(line, false)).toEqual({ whole: true });
		}
		for (const line of [...gatewayStart.slice(1), ...gatewayStop.slice(1)])
			expect(readGatewayLogLine(line, true)).toEqual({ whole: true });
		for (const line of [...gatewayStart, ...gatewayStop])
			expect(readGatewayLogLine(`${line} extra text`, true)).toEqual({
				whole: false,
			});
	});

	test("knows the close reasons of MediaMTX 1.23, whole", () => {
		for (const reason of [
			"stream unpublished",
			"i/o timeout",
			"failed to authenticate: authentication failed",
			"authentication failed: authentication failed",
		]) {
			const line = `2026/12/23 03:37:41 INF [RTMP] [conn ${PUBLISHER}] closed: ${reason}`;
			expect(readGatewayLogLine(line, true)).toEqual({
				event: { kind: "closed", conn: PUBLISHER },
				whole: true,
			});
			// More text after the gateway's own may be a client's.
			expect(readGatewayLogLine(`${line} extra`, true).whole).toBe(false);
		}
		const refused = `2026/12/23 03:43:16 WAR [SRT] [conn ${PUBLISHER}] failed to authenticate: authentication failed`;
		expect(readGatewayLogLine(refused, true)).toEqual({ whole: true });
		expect(readGatewayLogLine(`${refused} extra`, true).whole).toBe(false);
	});

	test("reads the path taken over, addresses in brackets, and journald's notice", () => {
		expect(parseGatewayLogLine(L.replaced)).toEqual({ kind: "replaced" });
		expect(parseGatewayLogLine(L.availableAlways)).toEqual({
			kind: "available",
		});
		expect(parseGatewayLogLine(L.ipv6Publishing)).toEqual({
			kind: "publishing",
			protocol: "rtmp",
			conn: "[2001:db8::32]:42816",
		});
		expect(parseGatewayLogLine(L.ipv6Closed)).toEqual({
			kind: "closed",
			conn: "[2001:db8::32]:42816",
		});
		expect(parseGatewayLogLine(L.suppressed, false)).toEqual({
			kind: "suppressed",
		});
		expect(
			parseGatewayLogLine(
				"Suppressed 12 messages from cerastream.service",
				false,
			),
		).toBeUndefined();
	});

	test("text a client chose is never read as an event", () => {
		// The gateway repeats a refused SRT stream id after "closed: ".
		const reflected = (text: string) =>
			`2026/12/06 15:00:00 INF [SRT] [conn 192.0.2.9:4000] closed: invalid stream ID '${text}'`;
		for (const text of [
			"[RTMP] [conn 192.0.2.32:1] is publishing to path 'publish/live'",
			"[path publish/live] stream is available and online, 1 track (H264)",
			"no stream is available on path 'publish/live'",
			"[path publish/live] closing existing publisher",
			"MediaMTX v1.19.2",
		])
			expect(parseGatewayLogLine(reflected(text))).toEqual({
				kind: "closed",
				conn: "192.0.2.9:4000",
			});
		// And not without the gateway's own stamp in front.
		expect(parseGatewayLogLine(L.publishing.slice(24))).toBeUndefined();
	});

	test("where a record came from decides what it may say", () => {
		// The gateway's lines only from its standard output.
		for (const line of [L.publishing, L.available, L.publisherEof, L.banner])
			expect(parseGatewayLogLine(line, false)).toBeUndefined();
		// journald's and systemd's only from themselves: on the gateway's
		// standard output they are text like any other.
		for (const line of [L.suppressed, L.unitStopped, L.unitFailed]) {
			expect(parseGatewayLogLine(line, true)).toBeUndefined();
			expect(readGatewayLogLine(line, true).whole).toBe(false);
		}
	});

	test("knows which lines are the gateway's own from start to end", () => {
		for (const line of [
			L.opened,
			L.available,
			L.availableAlways,
			L.publishing,
			L.srtPublishing,
			L.ipv6Publishing,
			L.reading,
			L.readerNoStream,
			L.readerClosed,
			L.publisherEof,
			L.publisherTimeout,
			L.ipv6Closed,
			L.replaced,
			L.banner,
			`2026/12/06 14:02:45 WAR [RTMP] [conn ${PUBLISHER}] skipping track 1 (H265)`,
			`2026/12/06 14:03:50 INF [RTMP] [conn 127.0.0.1:47976] closed: write tcp 127.0.0.1:1935->127.0.0.1:47976: write: broken pipe`,
			"2026/12/06 13:00:00 INF configuration loaded from /etc/ceralive/mediamtx.yml",
			"2026/12/06 13:00:00 INF [RTMP] listener opened on :1935",
			"2026/12/06 13:00:00 INF [SRT] listener opened on :8890 (UDP)",
		])
			expect([line, readGatewayLogLine(line, true).whole]).toEqual([
				line,
				true,
			]);
		// A close for a reason the gateway took from the client is still a close,
		// but not a line that is all the gateway's.
		const refused =
			"2026/12/06 15:00:00 INF [SRT] [conn 192.0.2.9:4000] closed: invalid stream ID 'x";
		expect(readGatewayLogLine(refused, true)).toEqual({
			event: { kind: "closed", conn: "192.0.2.9:4000" },
			whole: false,
		});
		for (const line of [
			"anything else",
			`${L.publishing}, as the client says`,
			`${L.reading.slice(0, L.reading.indexOf(","))}, 1 track (H264) and more`,
			"2026/12/06 13:00:00 ERR something broke",
		])
			expect([line, readGatewayLogLine(line, true).whole]).toEqual([
				line,
				false,
			]);
	});

	test("a reader is not a publisher, and other lines change nothing", () => {
		expect(parseGatewayLogLine(L.reading)).toEqual({ kind: "reading" });
		expect(parseGatewayLogLine(L.opened)).toBeUndefined();
		expect(parseGatewayLogLine(L.readerNoStream)).toEqual({
			kind: "no_stream",
		});
		expect(parseGatewayLogLine(L.readerClosed)).toEqual({
			kind: "closed",
			conn: "127.0.0.1:47976",
		});
		expect(
			parseGatewayLogLine(
				"2026/12/06 14:02:47 INF [RTMP] [conn 192.0.2.9:1] is publishing to path 'other/live'",
			),
		).toBeUndefined();
	});
});

/** The gateway's lines carry its date stamp; journald's and systemd's do not. */
const entry = (message: string, cursor: string, at: number): JournalEntry => ({
	message,
	cursor,
	at,
	stdout: /^\d{4}\//.test(message),
});

function journal() {
	let next = 0;
	let pending: JournalEntry[] = [];
	const all: JournalEntry[] = [];
	const reads: Array<string | undefined> = [];
	let fail = false;
	return {
		reads,
		push: (...messages: string[]) => {
			for (const message of messages) {
				const e = entry(message, `c${++next}`, 1_000 * next);
				pending.push(e);
				all.push(e);
			}
		},
		/** The next read returns everything again, as a read from the tail does. */
		replay: () => {
			pending = [...all];
		},
		/** `count` copies of `message`, evenly spread from `from` to `to` (ms). */
		burst: (message: string, count: number, from: number, to: number) => {
			for (let i = 0; i < count; i++) {
				const at = Math.round(from + ((to - from) * i) / count);
				const e = entry(message, `c${++next}`, at);
				pending.push(e);
				all.push(e);
			}
		},
		at: (at: number, ...messages: string[]) => {
			for (const message of messages) {
				const e = entry(message, `c${++next}`, at);
				pending.push(e);
				all.push(e);
			}
		},
		/** A standard-output record filed under a level the line named itself. */
		own: (at: number, ...messages: string[]) => {
			for (const message of messages) {
				const e = {
					...entry(message, `c${++next}`, at),
					stdout: true,
					ownLevel: true,
				};
				pending.push(e);
				all.push(e);
			}
		},
		/** A record on the gateway's standard output, whatever it looks like. */
		stdout: (at: number, ...messages: string[]) => {
			for (const message of messages) {
				const e = { ...entry(message, `c${++next}`, at), stdout: true };
				pending.push(e);
				all.push(e);
			}
		},
		fail: (on: boolean) => {
			fail = on;
		},
		read: async (cursor: string | undefined) => {
			reads.push(cursor);
			if (fail) throw new Error("journal unreadable");
			const out = pending;
			pending = [];
			return out;
		},
	};
}

describe("createIngestPublisherWatch", () => {
	test("a clean RTMP stop on MediaMTX 1.23 leaves no doubt", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.stdout(1000, L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);
		// The engine's reader closes in the same moment.
		j.stdout(
			60_000,
			`2026/12/23 03:37:41 INF [RTMP] [conn ${PUBLISHER}] closed: stream unpublished`,
			L.readerClosed,
		);
		await watch.poll();
		expect(watch.publisher()).toMatchObject({ present: false });
	});

	test("unknown until the log shows one way or the other", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.opened, L.readerClosed);
		await watch.poll();
		expect(watch.publisher().present).toBeUndefined();
		// A reader turned away: nothing publishes.
		j.push(L.readerNoStream);
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: false });
	});

	test("a reader being served shows a publisher from before the lines read, undated", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.reading);
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: true });
		// A reader turned away later ends it: its connection was never named.
		j.push(L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("a reader turned away does not end a publisher the log named", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.available, L.publishing, L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);
	});

	test("unknown until the first read; the seeded publisher keeps its start time", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		expect(watch.publisher().present).toBeUndefined();
		j.push(L.opened, L.available, L.publishing, L.reading);
		await watch.poll();
		const seeded = watch.publisher();
		expect(seeded.present).toBe(true);
		expect(seeded.protocol).toBe("rtmp");
		expect(seeded.since).toBe(2_000);
		expect(j.reads).toEqual([undefined]);
		// Later reads continue from the cursor.
		await watch.poll();
		expect(j.reads).toEqual([undefined, "c4"]);
		expect(watch.publisher().since).toBe(seeded.since);
	});

	test("a reader closing leaves the publisher; the publisher closing ends it", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.available, L.publishing);
		await watch.poll();
		j.push(L.readerClosed, L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);
		j.push(L.publisherEof);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("every return of a publisher is a new session, dated by its log line", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.available, L.publishing, L.publisherEof);
		await watch.poll();
		const gone = watch.publisher();
		expect(gone.present).toBe(false);
		j.push(L.opened, L.available, L.publishing);
		await watch.poll();
		const back = watch.publisher();
		expect(back.present).toBe(true);
		expect(gone.since).toBeUndefined();
		// Dated by the "stream is available" line, the first of the return.
		expect(back.since).toBe(5_000);
	});

	test("a gateway restart ends the publisher it had", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.available, L.publishing, L.unitStopped, L.banner);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("a MediaMTX stop and immediate restart leave the new publisher readable", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(1_000, L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);

		j.at(2_000, ...gatewayStop);
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: false, protocol: "rtmp" });

		j.at(2_100, ...gatewayStart);
		j.at(2_200, L.available, L.srtPublishing);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: true,
			protocol: "srt",
			since: 2_200,
		});
	});

	test("an unreadable journal forgets the answer and the cursor", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.available, L.publishing);
		await watch.poll();
		j.fail(true);
		await watch.poll();
		expect(watch.publisher().present).toBeUndefined();
		j.fail(false);
		await watch.poll();
		expect(j.reads.at(-1)).toBeUndefined();
	});

	test("an unreadable journal is lost lines: it cannot say until a later line does", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);
		j.fail(true);
		await watch.poll();
		// Not "nothing known": the publisher may have left unseen.
		expect(watch.publisher()).toEqual({ present: undefined, lossy: true });
		// Readable again, with nothing about the publisher: still cannot say.
		j.fail(false);
		j.push(L.opened);
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: undefined, lossy: true });
		j.push(L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
		j.fail(true);
		await watch.poll();
		j.fail(false);
		j.push(L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);
	});

	test("a first read that fails cannot say either", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.fail(true);
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: undefined, lossy: true });
	});

	test("forget makes the next poll read the tail again; the session keeps its name", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.push(L.available, L.publishing);
		await watch.poll();
		const before = watch.publisher();
		watch.forget();
		expect(watch.publisher().present).toBeUndefined();
		// The journal hands the same lines out again, with their own times.
		j.replay();
		await watch.poll();
		expect(j.reads).toEqual([undefined, undefined]);
		expect(watch.publisher()).toEqual(before);
	});
});

describe("a publisher that takes the path over", () => {
	test("the same address publishing again is a new session, and the old close does not end it", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(10_000, L.available, L.srtPublishing);
		await watch.poll();
		expect(watch.publisher().since).toBe(10_000);
		// The encoder reconnects from the same port: the gateway closes the old
		// publisher for the new one, and logs that close last.
		j.at(40_000, L.replaced, L.available, L.srtPublishing);
		j.at(40_100, L.srtClosed);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: true,
			protocol: "srt",
			since: 40_000,
		});
		// A close of that connection later is the new publisher's own.
		j.at(90_000, L.srtClosed);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});
});

describe("a log that may have lost lines", () => {
	const empty = (j: ReturnType<typeof journal>) => {
		j.at(1_000, L.available, L.publishing);
		j.at(2_000, L.publisherEof);
	};

	test("journald's notice: gone is unknown until a later line says so again", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
		// Lines were dropped: the publisher may have come back among them.
		j.at(32_000, L.suppressed);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: false,
		});
		// A reader turned away after the notice: still nothing publishes.
		j.at(34_000, L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("a notice read in the same batch as the close still leaves the answer open", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		j.at(32_000, L.suppressed);
		await watch.poll();
		expect(watch.publisher().present).toBeUndefined();
	});

	test("a publisher read after the notice is there", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		j.at(32_000, L.suppressed);
		j.at(34_000, L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: true,
			protocol: "rtmp",
			since: 34_000,
		});
	});

	test("the records journald lets through right after its notice are not read", async () => {
		// journald counts each record on its own. A client's text spans several
		// records; when the first of them is among the dropped ones, the next
		// record let through can be a line the client wrote, whole to look at.
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		j.at(32_000, L.suppressed);
		j.stdout(32_000, L.available, L.publishing);
		j.stdout(32_000 + QUARANTINE_MS, L.reading);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: false,
		});
		// The same for a line that would say the publisher left.
		const k = journal();
		const other = createIngestPublisherWatch({ read: k.read });
		k.at(1_000, L.available, L.publishing);
		k.at(32_000, L.suppressed);
		k.stdout(32_000, L.readerNoStream, L.publisherEof);
		await other.poll();
		expect(other.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: true,
		});
		// A second later the gateway's lines are read again.
		k.at(32_001 + QUARANTINE_MS, L.readerNoStream);
		await other.poll();
		expect(other.publisher().present).toBe(false);
	});

	test("a flood of lines is doubt before journald says anything", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		await watch.poll();
		// A reader retrying against the empty path, as fast as the engine does.
		j.burst(L.readerNoStream, FLOOD_LINES, 3_000, 13_000);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: false,
		});
		// The retries stopped; one more refusal well after them is trusted.
		j.at(13_000 + FLOOD_WINDOW_MS + 1_000, L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("fewer lines than a flood leave the answer alone", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		j.burst(L.readerNoStream, FLOOD_LINES - 10, 3_000, 10_000);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("a publisher and journald's notice in the same millisecond: the later one decides", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		// The publisher is logged, and the notice after it, with one clock time:
		// its close may be among the lines dropped.
		j.at(1_000, L.available, L.publishing, L.suppressed);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: true,
		});
		// A flood noticed at the publisher's own line leaves it standing: that
		// line was read, whatever else of that millisecond was not.
		const k = journal();
		const other = createIngestPublisherWatch({ read: k.read });
		for (let i = 0; i < FLOOD_LINES - 1; i++) k.at(1_000, L.readerNoStream);
		k.at(1_000, L.available, L.publishing);
		await other.poll();
		expect(other.publisher().present).toBe(true);
	});

	test("after lost lines a reader turned away ends the publisher the log had named", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(1_000, L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);
		// The publisher's close was among the lines journald dropped.
		j.at(32_000, L.suppressed);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: true,
		});
		j.at(40_000, L.opened, L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
		// And its return is a new session.
		j.at(50_000, L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: true,
			protocol: "rtmp",
			since: 50_000,
		});
	});

	test("a flood seen only in the tail of the log counts too", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		j.burst(L.readerNoStream, FLOOD_LINES, 3_000, 13_000);
		await watch.poll();
		watch.forget();
		j.replay();
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: false,
		});
	});
});

describe("text a client sent to the gateway's log", () => {
	// A stream id with line breaks in it: the gateway repeats it after
	// "closed: invalid stream ID '", and journald makes a record of every line.
	const refusedHead =
		"2026/12/06 15:00:00 INF [SRT] [conn 192.0.2.9:4000] closed: invalid stream ID 'x";
	const tail = "': invalid value";

	test("a line made to look like a publisher is not read", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(1_000, L.available, L.publishing);
		j.at(2_000, L.publisherEof);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
		j.stdout(60_000, refusedHead, L.available, L.srtPublishing, tail);
		await watch.poll();
		// Not there; and what was left unread counts as lines lost.
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: false,
		});
		j.at(90_000, L.opened, L.readerNoStream);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("a line made to look like the publisher leaving is not read", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(1_000, L.available, L.publishing);
		await watch.poll();
		for (const forged of [
			L.publisherEof,
			L.readerNoStream,
			L.banner,
			L.replaced,
			L.suppressed,
			L.unitStopped,
		]) {
			j.stdout(60_000, refusedHead, forged, tail);
			await watch.poll();
			expect([forged, watch.publisher().present]).toEqual([forged, undefined]);
		}
		// The publisher's own lines after that are read again.
		j.at(90_000, L.reading);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: true,
			protocol: "rtmp",
			since: 1_000,
		});
		j.at(95_000, L.publisherEof);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
	});

	test("a line that names its own level is not the gateway's", async () => {
		// journald limits each level apart. With the gateway's level used up it
		// drops the start of a client's text and still lets through a line of
		// it that begins `<3>`, without a notice: a whole gateway line to look
		// at, filed under a level the gateway never writes at.
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(1_000, L.available, L.publishing);
		j.at(2_000, L.publisherEof);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
		j.own(60_000, L.srtPublishing);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
		// What follows it within the second is left unread like any other
		// line after a client's text.
		j.stdout(60_500, L.available, L.srtPublishing);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: undefined,
			lossy: true,
			last: false,
		});
		j.stdout(62_000, L.available, L.srtPublishing);
		await watch.poll();
		expect(watch.publisher().present).toBe(true);
	});

	test("the lines of one write are left unread across two reads", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(1_000, L.available, L.publishing);
		j.at(2_000, L.publisherEof);
		j.stdout(60_000, refusedHead);
		await watch.poll();
		expect(watch.publisher().present).toBe(false);
		j.stdout(60_000 + QUARANTINE_MS, L.available, L.srtPublishing);
		await watch.poll();
		expect(watch.publisher().present).toBeUndefined();
	});

	test("a line the watch does not know costs nothing by itself", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.at(1_000, L.available, L.publishing);
		j.stdout(30_000, "2026/12/06 14:10:00 WAR something new");
		j.at(30_000 + QUARANTINE_MS + 1, L.publisherEof);
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: false, protocol: "rtmp" });
	});

	test("a tail cut off by its length may begin inside one write", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		j.stdout(1_000, L.available, L.srtPublishing);
		j.burst(L.opened, SEED_LINES - 2, 5_000, 3_600_000);
		await watch.poll();
		expect(watch.publisher().present).toBeUndefined();
		// The whole log of this boot begins with a line.
		const k = journal();
		const whole = createIngestPublisherWatch({ read: k.read });
		k.stdout(1_000, L.available, L.srtPublishing);
		k.burst(L.opened, 10, 5_000, 3_600_000);
		await whole.poll();
		expect(whole.publisher().present).toBe(true);
	});
});

describe("readGatewayJournal", () => {
	test("reads the gateway unit's tail first, then by cursor, bounded", async () => {
		const calls: Array<{ bin: string; args: string[]; opts: unknown }> = [];
		const run = (async (bin: string, args: string[], opts?: unknown) => {
			calls.push({ bin, args, opts });
			return `${JSON.stringify({
				__CURSOR: "s=1;i=2",
				__REALTIME_TIMESTAMP: "1765029767733759",
				MESSAGE: L.publishing,
				_TRANSPORT: "stdout",
				PRIORITY: "6",
			})}\nnot json\n${JSON.stringify({ MESSAGE: "no cursor" })}\n`;
		}) as unknown as Parameters<typeof readGatewayJournal>[1];
		const first = await readGatewayJournal(undefined, run);
		expect(first).toEqual([
			{
				cursor: "s=1;i=2",
				at: 1765029767733,
				message: L.publishing,
				stdout: true,
			},
		]);
		await readGatewayJournal("s=1;i=2", run);
		expect(calls[0]?.bin).toBe("journalctl");
		expect(calls[0]?.args).toEqual([
			"-u",
			"ceralive-rtmp-gateway.service",
			"-b",
			"-n",
			"1600",
			"-o",
			"json",
			"--output-fields=MESSAGE,_TRANSPORT,PRIORITY",
			"--no-pager",
		]);
		expect(calls[1]?.args.slice(2, 4)).toEqual(["--after-cursor", "s=1;i=2"]);
		expect(calls[0]?.opts).toMatchObject({ timeout: 1500, maxBuffer: 1048576 });
	});

	test("binary messages read as empty", () => {
		expect(
			parseJournalJson(
				JSON.stringify({
					__CURSOR: "c",
					MESSAGE: [1, 2],
					__REALTIME_TIMESTAMP: "x",
				}),
			),
		).toEqual([{ cursor: "c", message: "", at: 0, stdout: false }]);
	});

	test("only journald's word says a record is the gateway's standard output", () => {
		const record = (transport: unknown) =>
			parseJournalJson(
				JSON.stringify({
					__CURSOR: "c",
					MESSAGE: L.suppressed,
					__REALTIME_TIMESTAMP: "1000",
					...(transport === undefined ? {} : { _TRANSPORT: transport }),
				}),
			)[0]?.stdout;
		expect(record("stdout")).toBe(true);
		expect(record("driver")).toBe(false);
		expect(record("journal")).toBe(false);
		expect(record(undefined)).toBe(false);
	});

	test("a standard-output record under another level than the unit's is marked", () => {
		const record = (priority: unknown, transport = "stdout") =>
			parseJournalJson(
				JSON.stringify({
					__CURSOR: "c",
					MESSAGE: L.publishing,
					__REALTIME_TIMESTAMP: "1000",
					_TRANSPORT: transport,
					...(priority === undefined ? {} : { PRIORITY: priority }),
				}),
			)[0]?.ownLevel;
		expect(record("6")).toBeUndefined();
		expect(record("3")).toBe(true);
		expect(record("5")).toBe(true);
		expect(record(undefined)).toBe(true);
		// journald's own records are not the gateway's output at any level.
		expect(record("4", "driver")).toBeUndefined();
	});
});
