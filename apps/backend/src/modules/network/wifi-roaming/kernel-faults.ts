/**
 * Driver faults from the kernel log. An rtw89 radio whose firmware reports a
 * SER error can stay associated and stop sending: the link looks up while
 * nothing leaves it. A fault seen here goes to the coordinator, which has the
 * radio reassociated once and, if that does not bring it back, moves it.
 *
 * The log is read from `/dev/kmsg`, one record per read. Records older than
 * the watch are skipped, so a fault from before this backend started does not
 * act now.
 */

import { createReadStream, readdirSync, readlinkSync } from "node:fs";
import { basename } from "node:path";

/** A reader that failed is opened again this much later. */
export const KMSG_REOPEN_MS = 5_000;
/**
 * A record older than this when it is read is skipped. A reader opened again
 * after a long failure reads the ring from its start: an error from then is
 * not acted on now.
 */
export const KMSG_FRESH_MS = 30_000;

const SER =
	/^rtw89\S*\s+([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]):\s+SER catches error\b/i;

export type KmsgRecord = Readonly<{ seq: number; usec: number; text: string }>;

/** One `/dev/kmsg` record: `prio,seq,usec,flags;message`, then dictionary lines. */
export function parseKmsgRecord(raw: string): KmsgRecord | null {
	const semi = raw.indexOf(";");
	if (semi < 0) return null;
	const [, seq, usec] = raw.slice(0, semi).split(",");
	const s = Number(seq);
	const u = Number(usec);
	if (!Number.isSafeInteger(s) || !Number.isSafeInteger(u)) return null;
	const end = raw.indexOf("\n", semi);
	return {
		seq: s,
		usec: u,
		text: raw.slice(semi + 1, end < 0 ? undefined : end),
	};
}

/** The device of an rtw89 SER error line, such as `0002:21:00.0`, or null. */
export function serFaultDevice(text: string): string | null {
	return SER.exec(text)?.[1]?.toLowerCase() ?? null;
}

export type KernelLog = Readonly<{
	/** Opens the log; `stop` closes it. `error` may follow any record. */
	open(sink: {
		record(raw: string): void;
		error(error: unknown): void;
	}): () => void;
}>;

export type KernelFaultDeps = Readonly<{
	log: KernelLog;
	/** The interfaces of a bus device: a station and a hotspot may share one. */
	ifnamesOf(device: string): readonly string[];
	/** `ageMs`: how long before it was read the error was logged. */
	onFault(ifname: string, device: string, ageMs: number): void;
	/** CLOCK_MONOTONIC in ms, the clock of the log's timestamps. */
	monotonicMs(): number | undefined;
	after(ms: number, go: () => void): () => void;
	failed(error: unknown): void;
}>;

/** Follows the log until the returned stop is called. */
export function watchKernelFaults(deps: KernelFaultDeps): () => void {
	const since = deps.monotonicMs();
	// Without the log's clock no record is known to be new.
	if (since === undefined) return () => undefined;
	const fromUsec = since * 1000;
	let lastSeq = -1;
	let stopped = false;
	let close: (() => void) | null = null;
	let cancelReopen: (() => void) | null = null;
	const record = (raw: string) => {
		const r = parseKmsgRecord(raw);
		if (r === null || r.seq <= lastSeq) return;
		lastSeq = r.seq;
		if (r.usec < fromUsec) return;
		const device = serFaultDevice(r.text);
		if (device === null) return;
		const nowMs = deps.monotonicMs();
		if (nowMs === undefined) return;
		const ageMs = Math.max(0, nowMs - r.usec / 1000);
		if (ageMs > KMSG_FRESH_MS) return;
		for (const ifname of deps.ifnamesOf(device))
			deps.onFault(ifname, device, ageMs);
	};
	const open = () => {
		cancelReopen = null;
		if (stopped) return;
		let failed = false;
		close = deps.log.open({
			record,
			error: (error) => {
				// Overrun (EPIPE) or a closed reader: open again, skip what was seen.
				// The reader blocks for the next record, so no EAGAIN comes; a
				// record logged while it was closed is still in the ring then.
				if (stopped || failed) return;
				failed = true;
				close?.();
				close = null;
				deps.failed(error);
				cancelReopen = deps.after(KMSG_REOPEN_MS, open);
			},
		});
	};
	open();
	return () => {
		stopped = true;
		cancelReopen?.();
		close?.();
		close = null;
	};
}

/** `/dev/kmsg`, which the kernel serves one record per read. */
export const devKmsg: KernelLog = {
	open(sink) {
		const stream = createReadStream("/dev/kmsg", {
			encoding: "utf8",
			highWaterMark: 16_384,
		});
		stream.on("data", (chunk) => sink.record(String(chunk)));
		stream.on("error", (error) => sink.error(error));
		stream.on("end", () => sink.error(new Error("kmsg ended")));
		return () => {
			stream.removeAllListeners();
			stream.on("error", () => undefined);
			stream.destroy();
		};
	},
};

/** The interfaces whose `device` link ends in this bus device. */
export function ifnamesOfDevice(
	device: string,
	root = "/sys/class/net",
): readonly string[] {
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return [];
	}
	return names.filter((name) => {
		try {
			const link = readlinkSync(`${root}/${name}/device`);
			return basename(link).toLowerCase() === device;
		} catch {
			return false; // No device link: a virtual interface.
		}
	});
}
