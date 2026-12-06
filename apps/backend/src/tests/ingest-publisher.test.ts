import { describe, expect, test } from "bun:test";

import {
	createIngestPublisherWatch,
	FLOOD_LINES,
	FLOOD_WINDOW_MS,
	type JournalEntry,
	parseGatewayLogLine,
	parseJournalJson,
	readGatewayJournal,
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
		expect(parseGatewayLogLine(L.unitStopped)).toEqual({
			kind: "gateway_restarted",
		});
		expect(parseGatewayLogLine(L.unitFailed)).toEqual({
			kind: "gateway_restarted",
		});
		// Another unit's lines are not the gateway's.
		expect(
			parseGatewayLogLine("Stopped cerastream.service - Stream engine."),
		).toBeUndefined();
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
		expect(parseGatewayLogLine(L.suppressed)).toEqual({ kind: "suppressed" });
		expect(
			parseGatewayLogLine("Suppressed 12 messages from cerastream.service"),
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
				const entry = { message, cursor: `c${++next}`, at: 1_000 * next };
				pending.push(entry);
				all.push(entry);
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
				const entry = { message, cursor: `c${++next}`, at };
				pending.push(entry);
				all.push(entry);
			}
		},
		at: (at: number, ...messages: string[]) => {
			for (const message of messages) {
				const entry = { message, cursor: `c${++next}`, at };
				pending.push(entry);
				all.push(entry);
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
		expect(watch.publisher()).toEqual({ present: undefined, lossy: true });
		// A reader turned away after the notice: still nothing publishes.
		j.at(33_000, L.readerNoStream);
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
		j.at(33_000, L.available, L.publishing);
		await watch.poll();
		expect(watch.publisher()).toEqual({
			present: true,
			protocol: "rtmp",
			since: 33_000,
		});
	});

	test("a flood of lines is doubt before journald says anything", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		await watch.poll();
		// A reader retrying against the empty path, as fast as the engine does.
		j.burst(L.readerNoStream, FLOOD_LINES, 3_000, 13_000);
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: undefined, lossy: true });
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

	test("a flood seen only in the tail of the log counts too", async () => {
		const j = journal();
		const watch = createIngestPublisherWatch({ read: j.read });
		empty(j);
		j.burst(L.readerNoStream, FLOOD_LINES, 3_000, 13_000);
		await watch.poll();
		watch.forget();
		j.replay();
		await watch.poll();
		expect(watch.publisher()).toEqual({ present: undefined, lossy: true });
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
			})}\nnot json\n${JSON.stringify({ MESSAGE: "no cursor" })}\n`;
		}) as unknown as Parameters<typeof readGatewayJournal>[1];
		const first = await readGatewayJournal(undefined, run);
		expect(first).toEqual([
			{ cursor: "s=1;i=2", at: 1765029767733, message: L.publishing },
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
			"--output-fields=MESSAGE",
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
		).toEqual([{ cursor: "c", message: "", at: 0 }]);
	});
});
