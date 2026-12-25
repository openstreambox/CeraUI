/*
 * Task 12 — loop visibility.
 *
 * The 5s loops (heartbeat, device-stats broadcast, event broadcast) used to be
 * silent on success and swallow hardware-read failures. These tests prove the
 * opt-in observability contract:
 *   - a device-stats tick emits a debug collected-signal summary,
 *   - a collector that degrades to null on a real error emits a WARN naming the
 *     signal (silent /sys / /proc read failures become visible),
 *   - at warn level the per-tick debug lines are gone.
 *
 * Capture is done with a temporary in-memory Winston transport added to the
 * shared logger singleton; its own `level` is the gate under test (debug vs
 * warn), so we exercise the real level filtering rather than a stub.
 */
import { describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import winston from "winston";

import { logger } from "../helpers/logger.ts";
import {
	collectDeviceStats,
	createDeviceStatsState,
	type DeviceStatsDeps,
} from "../modules/system/device-stats.ts";
import { addClient, broadcast, removeClient } from "../rpc/events.ts";
import {
	onHeartbeatTick,
	startHeartbeat,
	stopHeartbeat,
} from "../rpc/heartbeat.ts";
import type { AppWebSocket } from "../rpc/types.ts";

interface CapturedRecord {
	level: string;
	message: string;
	[key: string]: unknown;
}

// Winston delivers to piped transports on a later tick — settle before asserting.
const flush = (): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, 15));

// A Stream transport carries its own `level`, so winston applies the real
// level filter before our capturing format runs — exactly the gate under test.
// The sink is a no-op writable; the capturing format records each accepted info.
async function withCapture(
	level: string,
	run: (records: CapturedRecord[]) => Promise<void>,
): Promise<void> {
	const records: CapturedRecord[] = [];
	const capture = winston.format((info) => {
		records.push({ ...info } as unknown as CapturedRecord);
		return info;
	});
	const transport = new winston.transports.Stream({
		stream: new Writable({
			write(_chunk, _enc, cb) {
				cb();
			},
		}),
		level,
		format: capture(),
	});
	logger.add(transport);
	try {
		await run(records);
	} finally {
		logger.remove(transport);
	}
}

const NETDEV =
	"Inter-|   Receive                                                |  Transmit\n" +
	" face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets\n" +
	"  eth0: 1000 100 0 0 0 0 0 0 500 100 0 0 0 0 0 0\n";

// A healthy host's `/proc/meminfo` — the memory collector WARNs on an
// unreadable one, so a stub claiming to be healthy has to provide it.
const MEMINFO =
	"MemTotal:        4194304 kB\n" +
	"MemFree:          524288 kB\n" +
	"MemAvailable:    3145728 kB\n" +
	"SwapTotal:             0 kB\n" +
	"SwapFree:              0 kB\n";

// A healthy host's cpufreq tree — same reasoning as MEMINFO above: the cpufreq
// collector WARNs when the policy directory cannot be enumerated.
const CPUFREQ_DIR = "/sys/devices/system/cpu/cpufreq";
const CPUFREQ_POLICIES = ["policy0", "policy4"];

// A healthy host's devfreq tree — same reasoning again: the ddr collector WARNs
// when the devfreq class directory cannot be enumerated.
// The GPU device is listed alongside it so the gpu collector's devfreq path
// answers too — a "healthy host" stub that made it fall through would report a
// measurable signal as unmeasured.
const DEVFREQ_DIR = "/sys/class/devfreq";
const DEVFREQ_DEVICES = ["dmc", "fb000000.gpu"];

function healthyDeps(
	overrides: Partial<DeviceStatsDeps> = {},
): DeviceStatsDeps {
	return {
		readText: async (path) => {
			if (path === "/proc/loadavg") return "0.50 0.40 0.30 1/200 1234\n";
			if (path === "/proc/net/dev") return NETDEV;
			if (path === "/proc/meminfo") return MEMINFO;
			if (path.startsWith(`${CPUFREQ_DIR}/`)) {
				return path.endsWith("cpuinfo_max_freq") ? "2400000\n" : "1008000\n";
			}
			if (path.startsWith(`${DEVFREQ_DIR}/`)) {
				if (path.endsWith("/load")) return "37@528000000Hz\n";
				return path.endsWith("/max_freq") ? "1560000000\n" : "528000000\n";
			}
			if (path.startsWith("/sys/block/")) return "0\n";
			throw new Error(`unexpected readText: ${path}`);
		},
		execFile: async (file) => {
			if (file === "df") {
				return {
					stdout: "        Used         Size Source\n   100  200 /dev/sda1\n",
					stderr: "",
				};
			}
			if (file === "rauc") {
				return { stdout: JSON.stringify({ booted: "rootfs.0" }), stderr: "" };
			}
			throw new Error(`unexpected execFile: ${file}`);
		},
		readDir: async (path) => {
			if (path === CPUFREQ_DIR) return CPUFREQ_POLICIES;
			if (path === DEVFREQ_DIR) return DEVFREQ_DEVICES;
			throw new Error(`unexpected readDir: ${path}`);
		},
		getSocTempRaw: () => "45.1 °C",
		now: () => 1000,
		...overrides,
	};
}

describe("loop visibility — device-stats", () => {
	test("at debug, a tick logs a collected-signal summary", async () => {
		await withCapture("debug", async (records) => {
			await collectDeviceStats(healthyDeps(), createDeviceStatsState());
			await flush();

			const tick = records.find((r) => r.message === "device-stats tick");
			expect(tick).toBeDefined();
			const signals = tick?.signals as Record<string, string>;
			// Extended with `memory` when the memory/swap collector landed, then
			// with `cpuFreq`: the summary names every signal the tick attempted,
			// including the ones whose payload fields are optional (there "null"
			// reads as "omitted").
			expect(Object.keys(signals).sort()).toEqual(
				[
					"cpuLoad1",
					"disk",
					"ifaceRxTx",
					"raucSlot",
					"socTemp",
					"memory",
					"cpuFreq",
					"ddr",
					"gpu",
				].sort(),
			);
			expect(signals.disk).toBe("ok");
			expect(signals.cpuLoad1).toBe("ok");
			expect(signals.socTemp).toBe("ok");
		});
	});

	test("an unchanged tick is not logged again before the heartbeat interval", async () => {
		await withCapture("debug", async (records) => {
			let now = 1_000;
			const deps = healthyDeps({ now: () => now });
			const state = createDeviceStatsState();
			for (let i = 0; i < 6; i++) {
				await collectDeviceStats(deps, state);
				now += 5_000;
			}
			await flush();

			// The first tick has no earlier sample to rate against, so the
			// interface rates arrive on the second: that change is logged, the
			// four steady ticks after it are not.
			const ticks = records.filter((r) => r.message === "device-stats tick");
			expect(
				ticks.map((t) => (t.signals as Record<string, string>).ifaceRxTx),
			).toEqual(["null", "ok"]);
		});
	});

	test("a tick whose signal summary changed is logged", async () => {
		await withCapture("debug", async (records) => {
			let now = 1_000;
			let loadReadable = true;
			const base = healthyDeps();
			const deps = healthyDeps({
				now: () => now,
				readText: async (path) => {
					if (path === "/proc/loadavg" && !loadReadable) {
						throw new Error("ENOENT: /proc/loadavg");
					}
					return base.readText(path);
				},
			});
			const state = createDeviceStatsState();
			await collectDeviceStats(deps, state);
			now += 5_000;
			loadReadable = false;
			await collectDeviceStats(deps, state);
			now += 5_000;
			await collectDeviceStats(deps, state);
			now += 5_000;
			loadReadable = true;
			await collectDeviceStats(deps, state);
			await flush();

			const ticks = records.filter((r) => r.message === "device-stats tick");
			expect(
				ticks.map((t) => (t.signals as Record<string, string>).cpuLoad1),
			).toEqual(["ok", "null", "ok"]);
		});
	});

	test("an unchanged tick is logged again after the heartbeat interval", async () => {
		await withCapture("debug", async (records) => {
			let now = 1_000;
			const deps = healthyDeps({ now: () => now });
			const state = createDeviceStatsState();
			// Two ticks to reach a steady summary (rates need an earlier sample).
			await collectDeviceStats(deps, state);
			now += 5_000;
			await collectDeviceStats(deps, state);
			now += 15 * 60_000 - 1;
			await collectDeviceStats(deps, state);
			now += 1;
			await collectDeviceStats(deps, state);
			await flush();

			expect(
				records.filter((r) => r.message === "device-stats tick"),
			).toHaveLength(3);
		});
	});

	test("a forced collector failure logs a WARN naming the signal", async () => {
		await withCapture("warn", async (records) => {
			const deps = healthyDeps({
				readText: async (path) => {
					if (path === "/proc/loadavg") {
						throw new Error("ENOENT: /proc/loadavg");
					}
					if (path === "/proc/net/dev") return NETDEV;
					if (path.startsWith("/sys/block/")) return "0\n";
					throw new Error(`unexpected readText: ${path}`);
				},
			});
			await collectDeviceStats(deps, createDeviceStatsState());
			await flush();

			const warn = records.find(
				(r) => r.message === "device-stats degraded" && r.signal === "cpuLoad1",
			);
			expect(warn).toBeDefined();
			expect(warn?.level).toBe("warn");
			expect(typeof warn?.reason).toBe("string");
		});
	});

	test("at default prod level (warn) a healthy tick logs no per-tick lines", async () => {
		await withCapture("warn", async (records) => {
			await collectDeviceStats(healthyDeps(), createDeviceStatsState());
			await flush();

			expect(
				records.find((r) => r.message === "device-stats tick"),
			).toBeUndefined();
			expect(records).toHaveLength(0);
		});
	});
});

describe("loop visibility — heartbeat + broadcast", () => {
	test("at debug, the heartbeat tick logs its cadence count", async () => {
		await withCapture("debug", async (records) => {
			startHeartbeat(10);
			try {
				await new Promise((resolve) => setTimeout(resolve, 45));
			} finally {
				stopHeartbeat();
			}
			await flush();

			const ticks = records.filter((r) => r.message === "heartbeat tick");
			expect(ticks.length).toBeGreaterThan(0);
			expect(typeof ticks[0]?.tick).toBe("number");
		});
	});

	test("at debug, only the first heartbeat tick is logged before the heartbeat interval", async () => {
		let pings = 0;
		const stop = onHeartbeatTick(() => {
			pings++;
		});
		try {
			await withCapture("debug", async (records) => {
				startHeartbeat(5);
				try {
					await new Promise((resolve) => setTimeout(resolve, 60));
				} finally {
					stopHeartbeat();
				}
				await flush();

				expect(pings).toBeGreaterThan(2);
				expect(
					records.filter((r) => r.message === "heartbeat tick"),
				).toHaveLength(1);
			});
		} finally {
			stop();
		}
	});

	test("at debug, a broadcast logs the event name and client count", async () => {
		const client = {
			data: { isAuthenticated: true, lastActive: Date.now() },
			send: () => {},
		} as unknown as AppWebSocket;
		addClient(client);
		try {
			await withCapture("debug", async (records) => {
				broadcast("loop-visibility-probe", { n: 1 });
				await flush();

				const entry = records.find(
					(r) =>
						r.message === "broadcast" && r.event === "loop-visibility-probe",
				);
				expect(entry).toBeDefined();
				expect(entry?.clients).toBe(1);
			});
		} finally {
			removeClient(client);
		}
	});

	test("at debug, a broadcast that reached no client logs nothing", async () => {
		await withCapture("debug", async (records) => {
			broadcast("loop-visibility-probe-unseen", { n: 1 });
			await flush();

			expect(records.find((r) => r.message === "broadcast")).toBeUndefined();
		});
	});

	test("at debug, the audio meter's pushes log nothing even with a client", async () => {
		const client = {
			data: { isAuthenticated: true, lastActive: Date.now() },
			send: () => {},
		} as unknown as AppWebSocket;
		addClient(client);
		try {
			await withCapture("debug", async (records) => {
				broadcast("audio-level", { seq: 1, rms_db: [-20], peak_db: [-10] });
				await flush();

				expect(records.find((r) => r.message === "broadcast")).toBeUndefined();
			});
		} finally {
			removeClient(client);
		}
	});

	test("production delivers periodic pushes without logging each one and still reports failed sends", async () => {
		const previous = process.env.NODE_ENV;
		const received: string[] = [];
		const client = {
			data: { isAuthenticated: true, lastActive: Date.now() },
			send: (message: string) => {
				const frame = JSON.parse(message);
				if (frame.sensors?.fail) return Promise.reject(new Error("offline"));
				if (frame.status?.fail) throw new Error("send failed");
				received.push(message);
			},
		} as unknown as AppWebSocket;
		process.env.NODE_ENV = "production";
		addClient(client);
		try {
			await withCapture("debug", async (records) => {
				const types = [
					"status",
					"sensors",
					"netif",
					"uplinks",
					"device-stats",
					"ping",
				];
				for (const type of types) broadcast(type, { sample: 1 });
				broadcast("status", { fail: true });
				broadcast("sensors", { fail: true });
				broadcast("notification", { sample: 2 });
				await flush();

				expect(received).toHaveLength(types.length + 1);
				expect(
					records.filter((r) => r.message === "broadcast").map((r) => r.event),
				).toEqual(["notification"]);
				expect(
					records.filter((r) => r.message === "Broadcast send error"),
				).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							level: "error",
							event: "status",
							failed: 1,
						}),
						expect.objectContaining({
							level: "error",
							event: "sensors",
							failed: 1,
						}),
					]),
				);
			});
		} finally {
			removeClient(client);
			if (previous === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = previous;
		}
	});

	test("at warn level a broadcast logs no per-tick line", async () => {
		await withCapture("warn", async (records) => {
			broadcast("loop-visibility-probe-2", { n: 2 });
			await flush();

			expect(records.find((r) => r.message === "broadcast")).toBeUndefined();
		});
	});
});
