import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ifnamesOfDevice,
	type KernelLog,
	KMSG_FRESH_MS,
	KMSG_REOPEN_MS,
	parseKmsgRecord,
	serFaultDevice,
	watchKernelFaults,
} from "./kernel-faults.ts";

const SER = "rtw89_8852be 0002:21:00.0: SER catches error: 0x1000";
const rec = (seq: number, ms: number, text: string) =>
	`3,${seq},${ms * 1000},-;${text}\n SUBSYSTEM=pci\n DEVICE=+pci:0002:21:00.0\n`;

describe("a kernel log record", () => {
	test("is read as its sequence, time and first line", () => {
		expect(parseKmsgRecord(rec(7, 1_500, SER))).toEqual({
			seq: 7,
			usec: 1_500_000,
			text: SER,
		});
		expect(parseKmsgRecord("no prefix")).toBeNull();
		expect(parseKmsgRecord("6,x,1,-;text")).toBeNull();
	});

	test("an rtw89 SER error names its device; nothing else does", () => {
		expect(serFaultDevice(SER)).toBe("0002:21:00.0");
		expect(
			serFaultDevice("rtw89_8852ce 0000:01:00.0: SER catches error: 0x1002"),
		).toBe("0000:01:00.0");
		expect(
			serFaultDevice("rtw89_8852be 0002:21:00.0: FW status = 0x0"),
		).toBeNull();
		expect(
			serFaultDevice("mt7921e 0000:01:00.0: SER catches error"),
		).toBeNull();
	});
});

function rig(startMs: number | null = 10_000) {
	const sinks: { record(raw: string): void; error(e: unknown): void }[] = [];
	const r = {
		opens: 0,
		closes: 0,
		faults: [] as string[],
		ages: [] as number[],
		clock: startMs,
		failures: 0,
		timers: [] as { ms: number; go: () => void }[],
		sinks,
	};
	const log: KernelLog = {
		open(sink) {
			r.opens += 1;
			sinks.push(sink);
			return () => {
				r.closes += 1;
			};
		},
	};
	const stop = watchKernelFaults({
		log,
		ifnamesOf: (d) => (d === "0002:21:00.0" ? ["wlan0"] : []),
		onFault: (ifname, device, ageMs) => {
			r.faults.push(`${ifname} ${device}`);
			r.ages.push(ageMs);
		},
		monotonicMs: () => r.clock ?? undefined,
		after: (ms, go) => {
			const t = { ms, go };
			r.timers.push(t);
			return () => {
				r.timers = r.timers.filter((x) => x !== t);
			};
		},
		failed: () => {
			r.failures += 1;
		},
	});
	const sink = () => sinks.at(-1) ?? { record() {}, error() {} };
	return { r, stop, sink };
}

describe("the kernel fault watch", () => {
	test("a SER error after the start is a fault of its interface; one before is not", () => {
		const { r, sink } = rig();
		sink().record(rec(1, 9_000, SER));
		sink().record(rec(2, 10_500, "wlan0: associated"));
		sink().record(rec(3, 10_600, SER));
		sink().record(
			rec(4, 10_700, "rtw89_8852be 0003:21:00.0: SER catches error: 0x1001"),
		);
		expect(r.faults).toEqual(["wlan0 0002:21:00.0"]);
	});

	test("a reader that fails is opened again later, and skips what it saw", () => {
		const { r, sink, stop } = rig();
		sink().record(rec(5, 11_000, SER));
		sink().error(new Error("EPIPE"));
		sink().error(new Error("EPIPE"));
		expect([r.closes, r.failures, r.timers.map((t) => t.ms)]).toEqual([
			1,
			1,
			[KMSG_REOPEN_MS],
		]);
		r.timers[0]?.go();
		expect(r.opens).toBe(2);
		sink().record(rec(5, 11_000, SER));
		sink().record(rec(6, 12_000, SER));
		expect(r.faults).toEqual(["wlan0 0002:21:00.0", "wlan0 0002:21:00.0"]);
		stop();
		expect(r.closes).toBe(2);
	});

	test("a reader opened again after a long failure skips errors too old to act on, and gives the age of the rest", () => {
		const { r, sink } = rig();
		sink().error(new Error("EACCES"));
		r.clock = 100_000;
		r.timers[0]?.go();
		// The ring from its start: an error from 80 s ago, one from 5 s ago.
		sink().record(rec(7, 20_000, SER));
		sink().record(rec(8, 95_000, SER));
		expect(r.faults).toEqual(["wlan0 0002:21:00.0"]);
		expect(r.ages).toEqual([5_000]);
		expect(KMSG_FRESH_MS).toBe(30_000);
	});

	test("a stop closes the reader and ends a reopen that waits", () => {
		const { r, sink, stop } = rig();
		sink().error(new Error("closed"));
		stop();
		expect(r.timers).toEqual([]);
		expect(r.opens).toBe(1);
	});

	test("with no clock nothing is read", () => {
		const { r } = rig(null);
		expect(r.opens).toBe(0);
	});
});

describe("the interfaces of a device", () => {
	test("are those whose device link ends in it", () => {
		const root = mkdtempSync(join(tmpdir(), "net-"));
		try {
			for (const [name, dev] of [
				["wlan0", "0002:21:00.0"],
				["ap0", "0002:21:00.0"],
				["wlan1", "1-1:1.0"],
			] as const) {
				mkdirSync(join(root, name));
				symlinkSync(
					`../../devices/platform/x/${dev}`,
					join(root, name, "device"),
				);
			}
			mkdirSync(join(root, "lo"));
			expect([...ifnamesOfDevice("0002:21:00.0", root)].sort()).toEqual([
				"ap0",
				"wlan0",
			]);
			expect(ifnamesOfDevice("0003:21:00.0", root)).toEqual([]);
			expect(ifnamesOfDevice("x", join(root, "none"))).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
