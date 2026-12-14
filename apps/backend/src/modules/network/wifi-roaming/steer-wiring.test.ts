import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SenderStats } from "@ceraui/srtla-send/control";
import { call } from "@orpc/server";
import { logger } from "../../../helpers/logger.ts";
import { createTurnOffWifiRoamingProcedure } from "../../../rpc/procedures/wifi-roaming.procedure.ts";
import { NmV1Model, settingBssid } from "../../../tests/helpers/nm-v1-model.ts";
import { FakeMarks, ID, O, X, Y } from "../../../tests/helpers/steer-rig.ts";
import { setStreamReconcileHoldReleasedForTest } from "../../system/stream-reconciliation-latch.ts";
import {
	noteWifiMutation,
	resetWifiMutationTokensForTests,
} from "../../wifi/wifi-mutation-tokens.ts";
import type { SupplicantStateSink } from "../wifi-supplicant-state.ts";
import type { ObserverStatus } from "./observer.ts";
import type { RadioRead, RadioView } from "./radio-port.ts";
import { createObserverRuntime, sweepLeftovers } from "./runtime.ts";
import type { StallFire } from "./stall-watch.ts";
import type { SteerLine } from "./steer-coordinator.ts";
import { SteerLoop } from "./steer-loop.ts";
import { ownedLeft } from "./steer-retire.ts";
import {
	CONNECT_AGAIN_MS,
	createLeftoverSweep,
	createSteering,
	defaultSteerIo,
	type SteerIo,
	type StreamSession,
	streamViewOf,
} from "./steer-wiring.ts";

const settle = async () => {
	for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
};

function box(over: Partial<SteerIo> = {}) {
	const nm = new NmV1Model();
	nm.addCounter();
	const wifi = (iface: "wlan0" | "wlan1") =>
		nm.addWifi({
			iface,
			permMac: ID[iface]?.permMac ?? "",
			ifindex: ID[iface]?.ifindex ?? 0,
			aps: [O, X, Y],
			at: O,
		});
	const r0 = wifi("wlan0");
	const r1 = wifi("wlan1");
	const log: string[] = [];
	const b = {
		nm,
		r0,
		r1,
		log,
		lines: [] as SteerLine[],
		owned: null as string | null,
		devs: "" as string | Error,
		onDevs: () => undefined as unknown,
		hotspots: new Set<string>(),
		stream: { state: "idle", generation: 0 } as StreamSession | undefined,
		sink: null as SupplicantStateSink | null,
		listeners: new Set<() => void>(),
		connectFails: false,
		connected: true,
		busListeners: 0,
		calls: 0,
		publishing: false,
		settled: true,
		connects: 0,
		polls: 0,
		reports: [] as SenderStats[],
		jobs: [] as { at: number; every: number | null; run: () => void }[],
		marks: new FakeMarks(),
		readmissions: [] as { ifname: string; slow: boolean }[],
		fault: null as
			| ((ifname: string, device: string, ageMs: number) => void)
			| null,
	};
	const iw = (types: [string, string][]) =>
		types
			.map(([i, t], n) => `phy#${n}\n\tInterface ${i}\n\t\ttype ${t}\n`)
			.join("");
	b.devs = iw([
		["wlan0", "managed"],
		["wlan1", "managed"],
	]);
	const add = (ms: number, every: number | null, run: () => void) => {
		const job = { at: nm.now + ms, every, run };
		b.jobs.push(job);
		return () => {
			b.jobs = b.jobs.filter((j) => j !== job);
		};
	};
	let n = 0;
	const transport = Object.assign(Object.create(nm.transport), {
		connect: async () => {
			b.connects += 1;
			if (b.connectFails) throw new Error("no bus");
		},
		disconnect: async () => {
			log.push("bus closed");
		},
		on: () => {
			b.busListeners += 1;
		},
		off: () => {
			b.busListeners -= 1;
		},
		callMethod: (c: Parameters<typeof nm.transport.callMethod>[0]) => {
			b.calls += 1;
			return nm.transport.callMethod(c);
		},
	});
	const io: SteerIo = {
		transport,
		actuator: {
			instance: "c0ffee01",
			run: nm.iw,
			boottimeMs: () => nm.now,
			readIfindex: (i) => nm.sysfsIfindex(i),
			readProcessStart: (pid) => nm.processStarts.get(pid) ?? null,
			readBootId: () => nm.bootId,
			readProcessExe: (pid) => nm.exe(pid),
			readInstalledVersion: async () => nm.packageVersion,
			owned: {
				read: async () => b.owned,
				write: async (t) => {
					b.owned = t;
				},
			},
			nonce: () => {
				n += 1;
				return n.toString(16).padStart(32, "0");
			},
		},
		marks: Object.assign(b.marks, {
			readmissions: () => b.readmissions,
			clear: (why: string) => {
				log.push(`marks cleared: ${why}`);
				b.marks.current = undefined;
			},
			onChange: (l: () => void) => {
				b.listeners.add(l);
				return () => b.listeners.delete(l);
			},
			report: (s: SenderStats) => {
				b.reports.push(s);
			},
		}),
		feed: (sink) => {
			b.sink = sink;
			return {
				get connected() {
					return b.connected;
				},
				start: () => {
					log.push("feed started");
				},
				stop: async () => {
					log.push("feed stopped");
				},
			};
		},
		lists: () => ({ adoptedMs: 0, pending: false }),
		wifiWork: () => ({ quiet: false, generation: 0 }),
		devs: async () => {
			b.onDevs();
			if (b.devs instanceof Error) throw b.devs;
			return b.devs;
		},
		hotspotModes: () => b.hotspots,
		publishing: () => b.publishing,
		settled: () => b.settled,
		now: () => nm.now,
		monotonicMs: () => nm.now,
		timers: {
			after: (ms, run) => add(ms, null, run),
			every: (ms, run) => add(ms, ms, run),
		},
		kernelFaults: (onFault) => {
			b.fault = onFault;
			return () => {
				b.fault = null;
			};
		},
		...over,
	};
	const step = async (ms: number) => {
		nm.now += ms;
		for (const job of b.jobs.filter((j) => j.at <= nm.now)) {
			if (job.every === null) b.jobs = b.jobs.filter((j) => j !== job);
			else job.at = nm.now + job.every;
			job.run();
		}
		if (nm.pendingRoams.length > 0) nm.runRoams();
		for (const d of [r0, r1])
			for (const a of d.aps) a.lastSeen = Math.floor(nm.now / 1000);
		await settle();
	};
	return Object.assign(b, { io, iw, step });
}

type TestBox = ReturnType<typeof box>;

const view = (iface: "wlan0" | "wlan1"): RadioView => ({
	id: `${ID[iface]?.permMac}/${iface}`,
	permanentMac: (ID[iface]?.permMac ?? "").toLowerCase(),
	ifname: iface,
	station: true,
	reserved: false,
	link: null,
	seenBssids: null,
	scanRule: null,
	addresses: [],
});
const READ: RadioRead = { radios: [view("wlan0"), view("wlan1")], skipped: [] };

function steering(b: TestBox, movePath: "in-bond" | "mark-first" = "in-bond") {
	const s = createSteering(b.io, {
		movePath,
		stream: () => b.stream,
		poll: async () => {
			b.polls += 1;
		},
		journal: (l) => b.lines.push(l),
	});
	const rounds = async (ms: number, read = READ) => {
		for (let t = 0; t < ms; t += 100) {
			if (t % 1_000 === 0) s.round(read, null);
			await b.step(100);
		}
	};
	return { s, rounds };
}

const sent = (b: TestBox) =>
	b.lines.flatMap((l) =>
		l.event === "steer-sent" ? [`${l.rule} ${l.op}`] : [],
	);
const locks = (b: TestBox) =>
	[b.r0, b.r1].map((d) => settingBssid(d.applied ?? []));

let open: TestBox[] = [];
const make = (over?: Partial<SteerIo>) => {
	const b = box(over);
	open.push(b);
	return b;
};
afterEach(() => {
	for (const b of open) expect(b.nm.violations).toEqual([]);
	open = [];
	resetWifiMutationTokensForTests();
});

/** A sender with two Wi-Fi links and a modem, all delivering. */
const stats = (atMs: number) =>
	({
		mode: "enhanced",
		delivery_report: 1,
		sender_session_id: "session-1",
		snapshot_mono_ms: atMs,
		snapshot_clock: "monotonic",
		links: ["wlan0", "wlan1", "usb0"].map((iface, i) => {
			const n = Math.floor((atMs * (iface === "usb0" ? 300 : 20)) / 1000);
			return {
				ip: `192.0.2.1${i}`,
				iface,
				connected: true,
				timed_out: false,
				incarnation: 1,
				originals_sent_total: n,
				originals_acked_total: n,
				originals_settled_total: n,
				last_original_ack_age_ms: 20,
				payload_gate: "open",
				payload_gate_reason: "",
				payload_gate_age_ms: 600_000,
			};
		}),
	}) as unknown as SenderStats;

describe("the level steer, put together", () => {
	test("rounds, reads and ends run by themselves; a stop leaves nothing", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		expect(b.log).toEqual(["feed started"]);
		await rounds(8_000);
		expect(sent(b)).toEqual(["split lock", "split move"]);
		expect(locks(b)).toEqual([O, X]);
		const stop = s.stop("stop");
		for (let i = 0; i < 20; i++) await b.step(100);
		await stop;
		expect(locks(b)).toEqual([null, null]);
		expect(s.status()).toMatchObject({ waiting: "stopped", leftover: [] });
		expect(b.log.slice(1)).toEqual([
			"marks cleared: stop",
			"feed stopped",
			"bus closed",
		]);
		expect(b.listeners.size).toBe(0);
		expect(b.busListeners).toBe(0);
		const { calls } = b;
		s.round(READ, null);
		for (let i = 0; i < 50; i++) await b.step(100);
		expect(b.calls).toBe(calls);
		expect(b.jobs).toEqual([]);
	});

	test("before boot has asked the engine, an idle stream moves nothing; then it does", async () => {
		const b = make();
		b.settled = false;
		const { rounds } = steering(b);
		await rounds(8_000);
		expect(sent(b)).toEqual([]);
		expect(locks(b)).toEqual([null, null]);
		expect(b.calls).toBe(0);
		b.settled = true;
		await rounds(8_000);
		expect(sent(b)).toEqual(["split lock", "split move"]);
		expect(locks(b)).toEqual([O, X]);
	});

	test("the stop returns in its time, and names what stayed", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		b.nm.startAttempt(b.r1, X);
		let over = false;
		const stop = s.stop("stop").then(() => {
			over = true;
		});
		for (let i = 0; i < 15; i++) await b.step(100);
		expect(over).toBe(false);
		await b.step(150);
		expect(over).toBe(true);
		await stop;
		expect(s.status().leftover).toHaveLength(2);
	});

	test("switched off, it waits out an attempt, and a second call changes nothing", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		b.nm.startAttempt(b.r1, X);
		let over = false;
		const off = s.stop("flag-off").then(() => {
			over = true;
		});
		for (let i = 0; i < 100; i++) await b.step(100);
		void s.stop("flag-off");
		for (let i = 0; i < 100; i++) await b.step(100);
		expect(over).toBe(false);
		expect(locks(b)).toEqual([O, X]);
		b.nm.finishAttempt(b.r1);
		for (let i = 0; i < 30; i++) await b.step(100);
		expect(over).toBe(true);
		await off;
		expect(locks(b)).toEqual([null, null]);
		expect(sent(b).slice(2)).toEqual(["flag-off clear", "flag-off clear"]);
		expect(b.log.slice(1)).toEqual([
			"marks cleared: flag-off",
			"feed stopped",
			"bus closed",
		]);
		expect(b.listeners.size).toBe(0);
		// A shutdown after it has nothing left to do.
		await s.stop("stop");
		expect(b.log).toHaveLength(4);
		expect(b.jobs.filter((j) => j.every !== null)).toEqual([]);
	});

	test("switched off by its command while a stream runs: two clears, and nothing else is touched", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		const stream = { state: "streaming", generation: 1 } as StreamSession;
		b.stream = stream;
		await rounds(3_000);
		expect(locks(b)).toEqual([O, X]);
		const runtime = createObserverRuntime({
			now: () => b.nm.now,
			sender: {
				poll: async () => undefined,
				snapshot: () => undefined,
				view: () => ({}) as never,
				close: () => undefined,
			},
			radios: { read: async () => READ },
			loss: {
				watch: () => undefined,
				tick: async () => undefined,
				settled: async () => undefined,
				drain: () => [],
				dropped: () => 0,
				status: () => null,
			},
			io: {
				writeStatus: async () => undefined,
				appendJournal: async () => undefined,
			},
			steer: s,
			setInterval: () => 1,
			clearInterval: () => undefined,
		});
		const config = { wifi_roaming: { level: "steer" as "steer" | "off" } };
		let saves = 0;
		let offs = 0;
		let over = false;
		const command = createTurnOffWifiRoamingProcedure({
			settings: async () => ({
				getConfig: () => config,
				saveConfig: () => {
					saves += 1;
				},
			}),
			turnOff: async () => {
				offs += 1;
				await runtime.flagOff();
				over = true;
			},
		});
		const press = () =>
			call(command, undefined, {
				context: {
					isAuthenticated: () => true,
					markActive: () => undefined,
				} as never,
			});
		// The second radio is in an attempt: it must not lose its lock in it.
		b.nm.startAttempt(b.r1, X);
		const from = b.nm.calls.length;
		expect(await press()).toEqual({ success: true });
		for (let i = 0; i < 200; i++) await b.step(100);
		expect(await press()).toEqual({ success: true });
		for (let i = 0; i < 100; i++) await b.step(100);
		expect(over).toBe(false);
		expect(locks(b)).toEqual([O, X]);
		b.nm.finishAttempt(b.r1);
		for (let i = 0; i < 30; i++) await b.step(100);
		expect(over).toBe(true);
		expect({ saves, offs, level: config.wifi_roaming.level }).toEqual({
			saves: 1,
			offs: 1,
			level: "off",
		});
		expect(locks(b)).toEqual([null, null]);
		expect(sent(b).slice(2)).toEqual(["flag-off clear", "flag-off clear"]);
		// The stream, its links and its radios: as they were.
		expect(b.stream).toBe(stream);
		expect([b.r0.state, b.r1.state]).toEqual([100, 100]);
		expect(b.marks.log).toEqual([]);
		const asked = new Set(b.nm.calls.slice(from).map((c) => c.member));
		expect([...asked].filter((m) => !m?.startsWith("Get"))).toEqual([
			"Reapply",
		]);
	});

	test("switched off with a link still out, reports come in until it is back", async () => {
		for (const ends of ["the link is back", "the backend stops"] as const) {
			const b = make();
			const { s, rounds } = steering(b);
			await rounds(8_000);
			b.readmissions = [{ ifname: "wlan1", slow: false }];
			let over = false;
			const off = s.stop("flag-off").then(() => {
				over = true;
			});
			for (let i = 0; i < 900; i++) await b.step(100);
			// The locks are off and the bus is closed; only the link is awaited.
			expect(locks(b)).toEqual([null, null]);
			expect(b.log.at(-1)).toBe("bus closed");
			expect(over).toBe(false);
			const { length } = b.reports;
			s.reply({} as SenderStats);
			expect(b.reports.length).toBe(length + 1);
			if (ends === "the link is back") b.readmissions = [];
			else await s.stop("stop");
			for (let i = 0; i < 10; i++) await b.step(100);
			expect(over).toBe(true);
			await off;
			expect(b.jobs.filter((j) => j.every !== null)).toEqual([]);
		}
	});

	test("switched off, and then the backend stops: it ends in the stop's time", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		b.nm.startAttempt(b.r1, X);
		const off = s.stop("flag-off");
		for (let i = 0; i < 50; i++) await b.step(100);
		let over = false;
		const stop = s.stop("stop").then(() => {
			over = true;
		});
		for (let i = 0; i < 15; i++) await b.step(100);
		expect(over).toBe(false);
		await b.step(150);
		expect(over).toBe(true);
		await stop;
		for (let i = 0; i < 10; i++) await b.step(100);
		await off;
		expect(s.status().leftover).toHaveLength(2);
		expect(b.log.filter((l) => l === "bus closed")).toHaveLength(1);
	});

	test("switched off, forty seconds are the end of it", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		b.nm.startAttempt(b.r1, X);
		let over = false;
		void s.stop("flag-off").then(() => {
			over = true;
		});
		for (let i = 0; i < 395; i++) await b.step(100);
		expect(over).toBe(false);
		for (let i = 0; i < 10; i++) await b.step(100);
		expect(over).toBe(true);
		expect(s.status().leftover).toHaveLength(2);
	});

	test("a bus that does not open is tried again, not at every round", async () => {
		const b = make();
		b.connectFails = true;
		const { rounds } = steering(b);
		await rounds(CONNECT_AGAIN_MS - 500);
		expect(b.connects).toBe(1);
		await rounds(CONNECT_AGAIN_MS);
		expect(b.connects).toBe(2);
		b.connectFails = false;
		await rounds(3 * CONNECT_AGAIN_MS);
		expect(b.connects).toBe(3);
	});

	test("a hotspot on the phy right before the request, or an unreadable list, stops it", async () => {
		for (const devs of [
			new Error("iw"),
			"",
			"phy#0\n\tInterface wlan0\n\t\ttype managed\nphy#1\n\tInterface wlan1\n\t\ttype managed\n\tInterface clap-wlan1\n\t\ttype AP\n",
		]) {
			const b = make();
			b.devs = devs;
			const { s, rounds } = steering(b);
			await rounds(6_000);
			expect(sent(b)).toEqual([]);
			expect(s.status().notSent).toMatchObject({ why: "reserved" });
		}
	});

	test("a radio set up as a hotspot right before the request, not up yet, stops it", async () => {
		for (const iface of ["wlan0", "wlan1"]) {
			const b = make();
			const { s, rounds } = steering(b);
			let reads = 0;
			b.onDevs = () => {
				// The round saw none; the last look may not rely on that.
				reads += 1;
				b.hotspots.add(ID[iface]?.permMac.toLowerCase() ?? "");
			};
			await rounds(6_000);
			expect(reads).toBeGreaterThan(0);
			expect(sent(b)).toEqual([]);
			expect(s.status().notSent).toMatchObject({ why: "reserved" });
		}
	});

	test("a radio set up as a hotspot is left alone, by its MAC", async () => {
		const b = make();
		b.hotspots.add((ID.wlan1?.permMac ?? "").toLowerCase());
		const { s, rounds } = steering(b);
		await rounds(6_000);
		expect(sent(b)).toEqual([]);
		expect(s.status().radios[1]?.unsteerable).toBe("hotspot-mode");
	});

	test("the observer's level and slope are each radio's own", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		const status = {
			radios: [
				{ id: view("wlan0").id, signalDbm: -50, slopeDbPerS: 0 },
				{ id: view("wlan1").id, signalDbm: -80, slopeDbPerS: null },
			],
		} as unknown as ObserverStatus;
		const [, , at1] = b.r1.aps;
		for (const a of b.r1.aps) if (a.bssid === X) a.strength = 30;
		expect(at1?.bssid).toBe(Y);
		for (let t = 0; t < 30; t++) {
			s.round(READ, status);
			for (let i = 0; i < 10; i++) await b.step(100);
		}
		expect(sent(b).at(-1)).toBe("let-go move");
		expect(locks(b)).toEqual([O, Y]);
	});

	test("a stream that is not surely off is not idle", async () => {
		expect(streamViewOf(undefined)).toEqual({ state: "starting", epoch: 0 });
		for (const state of [
			"starting",
			"reconfiguring",
			"stopping",
			"stop_failed",
			"reconciling",
		])
			expect(streamViewOf({ state, generation: 3 })).toEqual({
				state: "starting",
				epoch: 3,
			});
		expect(streamViewOf({ state: "idle", generation: 3 }).state).toBe("idle");
		expect(streamViewOf({ state: "streaming", generation: 3 }).state).toBe(
			"streaming",
		);
		const b = make();
		b.stream = undefined;
		const { s, rounds } = steering(b);
		await rounds(8_000);
		expect(sent(b)).toEqual([]);
		expect(s.status().waiting).toBe("no-report");
	});

	test("the Wi-Fi client's signals and the sender's replies arrive", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		b.sink?.reason("wlan1", 3);
		expect(s.status().holds).toMatchObject([{ bssid: X }]);
		b.sink?.state("wlan0", "completed");
		b.sink?.reason("wlan0", 3);
		expect(s.status().holds).toHaveLength(1);
		// What was known before the client's bus went means nothing after it.
		await rounds(1_000);
		b.sink?.reset();
		b.sink?.reason("wlan0", 3);
		expect(s.status().holds).toHaveLength(1);
		const stats = { mode: "enhanced", links: [] } as unknown as SenderStats;
		s.reply(stats);
		s.reply(null);
		expect(b.reports).toEqual([stats]);
	});

	test("a driver fault in the kernel log has the radio reassociated once, until the stop", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		expect(locks(b)).toEqual([O, X]);
		b.stream = { state: "streaming", generation: 1 };
		const go = async (ms: number) => {
			for (let t = 0; t < ms; t += 1_000) {
				s.reply(stats(b.nm.now));
				await rounds(1_000);
			}
		};
		await go(5_000);
		expect(b.nm.reattaches).toEqual([]);
		// One error comes as several lines.
		b.fault?.("wlan0", "0002:21:00.0", 0);
		b.fault?.("wlan0", "0002:21:00.0", 0);
		await go(15_000);
		expect(b.lines.filter((l) => l.event === "steer-driver-fault")).toEqual([
			{ event: "steer-driver-fault", ifname: "wlan0", device: "0002:21:00.0" },
		]);
		expect(b.nm.reattaches).toHaveLength(1);
		expect(
			b.lines.filter((l) => l.event === "steer-reattach").map((l) => l.outcome),
		).toEqual(["requested"]);
		// It faults again; the other radio faults within the same report
		// interval. The one just reassociated shows only what it sent before,
		// so it does not count as carrying.
		s.reply(stats(b.nm.now));
		b.fault?.("wlan0", "0002:21:00.0", 0);
		s.round(READ, null);
		await b.step(100);
		expect(b.nm.reattaches).toHaveLength(2);
		b.fault?.("wlan1", "0003:31:00.0", 0);
		s.round(READ, null);
		await b.step(100);
		expect(b.nm.reattaches).toHaveLength(2);
		// Confirmed again after its reassociation: now the other one may go.
		s.reply(stats(b.nm.now));
		s.round(READ, null);
		await b.step(100);
		expect(b.nm.reattaches).toHaveLength(3);
		const stop = s.stop("stop");
		for (let i = 0; i < 20; i++) await b.step(100);
		await stop;
		expect(b.fault).toBeNull();
	});
});

describe("the level rescue, put together", () => {
	const fireOn = (b: TestBox): StallFire => ({
		radio: view("wlan0").id,
		ifname: "wlan0",
		origin: O,
		path: "mintx",
		stalledMs: 420,
		inactiveMs: 430,
		txDuring: 9,
		at: b.nm.now,
		generation: 1,
	});
	function rescuing(b: TestBox, current: { now: boolean }) {
		const s = createSteering(b.io, {
			movePath: "in-bond",
			mode: "rescue",
			stallCurrent: () => current.now,
			stream: () => b.stream,
			poll: async () => {
				b.polls += 1;
			},
			journal: (l) => b.lines.push(l),
		});
		const rounds = async (ms: number) => {
			for (let t = 0; t < ms; t += 100) {
				if (t % 1_000 === 0) {
					if (b.stream?.state === "streaming") s.reply(stats(b.nm.now));
					s.round(READ, null);
				}
				await b.step(100);
			}
		};
		return { s, rounds };
	}

	test("moves nothing on its own; a fire of the stall watch moves its radio off that AP", async () => {
		const b = make();
		const { s, rounds } = rescuing(b, { now: true });
		await rounds(8_000);
		b.stream = { state: "streaming", generation: 1 };
		await rounds(30_000);
		expect(sent(b)).toEqual([]);
		expect(locks(b)).toEqual([null, null]);
		expect(await s.hold(view("wlan0").id, "wlan0")).toBeNull();
		s.stalled(fireOn(b));
		await rounds(5_000);
		expect(b.lines.find((l) => l.event === "steer-stall")).toMatchObject({
			ifname: "wlan0",
			origin: O,
		});
		expect(sent(b)).toContain("stall move");
		expect(b.nm.position(b.r0)).not.toBe(O);
		const stop = s.stop("stop");
		for (let i = 0; i < 20; i++) await b.step(100);
		await stop;
	});

	test("after the stop a fire changes nothing and the watch is held", async () => {
		const b = make();
		const { s, rounds } = rescuing(b, { now: true });
		await rounds(8_000);
		b.stream = { state: "streaming", generation: 1 };
		await rounds(10_000);
		const stop = s.stop("stop");
		for (let i = 0; i < 20; i++) await b.step(100);
		await stop;
		const lines = b.lines.length;
		s.stalled(fireOn(b));
		for (let i = 0; i < 50; i++) await b.step(100);
		expect(b.lines.length).toBe(lines);
		expect(sent(b)).toEqual([]);
		expect(await s.hold(view("wlan0").id, "wlan0")).toBe("stopped");
	});

	/**
	 * Replies and rounds once a second, by elapsed time: the model's steps run
	 * long while a radio roams. `drained` holds wlan0's link back from then on.
	 */
	function sending(b: TestBox, s: ReturnType<typeof createSteering>) {
		const at = { drained: null as number | null, rounds: true };
		let next = b.nm.now;
		const go = async (ms: number) => {
			const end = b.nm.now + ms;
			while (b.nm.now < end) {
				if (b.nm.now >= next) {
					next = b.nm.now + 1_000;
					if (b.stream?.state === "streaming") {
						const r = stats(b.nm.now);
						if (at.drained !== null) drain(r, "wlan0", at.drained, b.nm.now);
						s.reply(r);
					}
					if (at.rounds) s.round(READ, null);
				}
				await b.step(100);
			}
		};
		return { at, go };
	}
	const stallLines = (b: TestBox) =>
		b.lines.filter((l) => l.event === "steer-stall");
	const stallMoves = (b: TestBox) =>
		sent(b).filter((x) => x === "stall move").length;

	/** Rescuing, streaming for 30 s, all links delivering. */
	async function streaming() {
		const b = make();
		const { s } = rescuing(b, { now: false });
		const d = sending(b, s);
		await d.go(8_000);
		b.stream = { state: "streaming", generation: 1 };
		await d.go(30_000);
		expect(sent(b)).toEqual([]);
		const stop = async () => {
			const done = s.stop("stop");
			for (let i = 0; i < 20; i++) await b.step(100);
			await done;
		};
		return { b, s, ...d, stop };
	}

	test("a link the sender has drained moves off its AP without a fire, within 10 s", async () => {
		const { b, at, go, stop } = await streaming();
		const from = b.nm.now;
		at.drained = from;
		let moved: number | null = null;
		for (let i = 0; i < 200 && moved === null; i++) {
			await go(100);
			if (stallMoves(b) > 0) moved = b.nm.now - from;
		}
		expect(moved).not.toBeNull();
		expect(moved as number).toBeLessThan(10_000);
		// The move done, the link delivers again: one stall, one move.
		at.drained = null;
		await go(15_000);
		expect(b.nm.position(b.r0)).not.toBe(O);
		expect(stallLines(b)).toHaveLength(1);
		expect(stallLines(b)[0]).toMatchObject({
			ifname: "wlan0",
			origin: O,
			path: "sender",
		});
		expect(stallMoves(b)).toBe(1);
		await stop();
	});

	test("a sender stall the link recovers from before the send moves nothing", async () => {
		const { b, s, at, go, stop } = await streaming();
		let injected = 0;
		// While the move is checked before its send, the next reply shows the
		// link delivering again; no round reads it first.
		b.onDevs = () => {
			if (stallLines(b).length === 0 || injected > 0) return;
			injected = b.nm.now;
			at.drained = null;
			at.rounds = false;
			s.reply(stats(b.nm.now));
		};
		at.drained = b.nm.now;
		await go(10_000);
		expect(stallLines(b)).toHaveLength(1);
		expect(injected).toBeGreaterThan(0);
		expect(stallMoves(b)).toBe(0);
		expect(b.nm.position(b.r0)).toBe(O);
		await stop();
	});

	test("a dead report from before a roam neither moves the radio back nor holds its new AP", async () => {
		const { b, s, at, go, stop } = await streaming();
		// wlan0's link reads dead on O ...
		at.drained = b.nm.now - 5_000;
		at.rounds = false;
		await go(1_000);
		// ... then the radio is on X before a round reads it, and no new report.
		b.nm.reactivate(b.r0, X);
		at.drained = null;
		b.stream = { state: "streaming", generation: 1 };
		for (let i = 0; i < 5; i++) {
			s.round(READ, null);
			await b.step(100);
		}
		expect(b.nm.position(b.r0)).toBe(X);
		expect(s.status().holds).toEqual([]);
		at.rounds = true;
		await go(12_000);
		expect(s.status().holds).toEqual([]);
		expect(stallLines(b)).toEqual([]);
		expect(stallMoves(b)).toBe(0);
		expect(b.nm.position(b.r0)).toBe(X);
		await stop();
	});

	test("a sender stall from an association that has since begun again moves nothing", async () => {
		const { b, at, go, stop } = await streaming();
		let again = 0;
		// As the stall is journalled, wlan0 associates to O afresh, before the
		// move reads it; the only dead report is from the association before.
		const push = b.lines.push.bind(b.lines);
		b.lines.push = (...ls) => {
			const n = push(...ls);
			if (again === 0 && ls.some((l) => l.event === "steer-stall")) {
				again = b.nm.now;
				at.drained = null;
				at.rounds = false;
				b.nm.selfRoam(b.r0, O);
			}
			return n;
		};
		at.drained = b.nm.now;
		await go(10_000);
		expect(stallLines(b)).toHaveLength(1);
		expect(again).toBeGreaterThan(0);
		expect(stallMoves(b)).toBe(0);
		expect(b.nm.position(b.r0)).toBe(O);
		await stop();
	});

	test("a drained link keeps its stall budget when its connection is activated again", async () => {
		const { b, at, go, stop } = await streaming();
		at.drained = b.nm.now;
		await go(35_000);
		const first = stallMoves(b);
		expect(first).toBeGreaterThanOrEqual(1);
		const ap = b.nm.position(b.r0);
		b.nm.reactivate(b.r0, ap === null ? O : ap);
		await go(35_000);
		expect(stallMoves(b)).toBeLessThanOrEqual(2);
		await stop();
	});

	test("a link that stays drained is moved at most twice, however long it lasts", async () => {
		const { b, at, go, stop } = await streaming();
		at.drained = b.nm.now;
		await go(60_000);
		expect(stallMoves(b)).toBeGreaterThanOrEqual(1);
		expect(stallMoves(b)).toBeLessThanOrEqual(2);
		await stop();
	});
});

/** The sender holds `iface` back from `fromMs` on: nothing sent or confirmed. */
function drain(r: SenderStats, iface: string, fromMs: number, atMs: number) {
	const l = (r.links as unknown as Record<string, unknown>[]).find(
		(x) => x.iface === iface,
	);
	if (l === undefined) return;
	const n = Math.floor((fromMs * 20) / 1000);
	Object.assign(l, {
		originals_sent_total: n,
		originals_acked_total: n,
		originals_settled_total: n,
		last_original_ack_age_ms: atMs - fromMs + 20,
		payload_gate: "pulled",
		payload_gate_reason: "unacked",
		payload_gate_age_ms: atMs - fromMs,
	});
}

describe("a link that is taken out first", () => {
	const weak = {
		radios: [{ id: view("wlan1").id, signalDbm: -80, slopeDbPerS: -0.2 }],
	} as unknown as ObserverStatus;

	/** Streaming for over a minute, and a fading radio's link just set out. */
	async function out() {
		const b = make();
		const { s, rounds } = steering(b, "mark-first");
		await rounds(8_000);
		b.stream = { state: "streaming", generation: 1 };
		let steps = 0;
		const go = async (ms: number, status: ObserverStatus | null) => {
			for (let t = 0; t < ms; t += 100) {
				if (steps++ % 10 === 0) {
					s.reply(stats(b.nm.now));
					s.round(READ, status);
				}
				await b.step(100);
			}
		};
		await go(66_000, null);
		expect(b.polls).toBe(0);
		for (const a of b.r1.aps) if (a.bssid === X) a.strength = 30;
		for (let i = 0; i < 200 && b.marks.log.length === 0; i++)
			await go(100, weak);
		expect(b.marks.log[0]).toBe("set wlan1");
		b.polls = 0;
		return { b, s, go };
	}

	test("has the sender asked four times a second, from the start", async () => {
		const { b, go } = await out();
		await go(700, weak);
		expect(b.polls).toBeGreaterThanOrEqual(2);
		await go(1_000, weak);
		expect(b.polls).toBeLessThanOrEqual(7);
	});

	test("until it is back", async () => {
		const { b, go } = await out();
		b.marks.current = { state: "ended", reason: "expired" };
		for (const l of b.listeners) l();
		await go(400, null);
		expect(b.polls).toBe(0);
	});

	test("until it is back, also when nobody says so", async () => {
		const { b, go } = await out();
		// Nowhere to go any more, so it is not taken out again.
		for (const a of b.r1.aps) a.strength = 30;
		b.marks.current = { state: "ended", reason: "expired" };
		await go(1_000, null);
		b.polls = 0;
		await go(2_000, null);
		expect(b.polls).toBe(0);
	});

	test("and the notice itself ends it", async () => {
		const { b } = await out();
		const { length } = b.jobs;
		b.marks.current = { state: "ended", reason: "expired" };
		for (const l of b.listeners) l();
		expect(b.jobs).toHaveLength(length - 1);
	});

	test("a stop ends it at once", async () => {
		const { b, s } = await out();
		const stop = s.stop("stop");
		expect(b.jobs.filter((j) => j.every !== null)).toEqual([]);
		for (let i = 0; i < 20; i++) await b.step(100);
		await stop;
		expect(b.polls).toBe(0);
	});

	test("not for a link that could not be taken out", async () => {
		const b = make();
		b.marks.refuse = "no-session";
		const { s, rounds } = steering(b, "mark-first");
		await rounds(8_000);
		b.stream = { state: "streaming", generation: 1 };
		for (let t = 0; t < 90_000; t += 100) {
			if (t === 66_000)
				for (const a of b.r1.aps) if (a.bssid === X) a.strength = 30;
			if (t % 1_000 === 0) {
				s.reply(stats(b.nm.now));
				s.round(READ, t < 66_000 ? null : weak);
			}
			await b.step(100);
			// A mark of somebody else on the same link.
			b.marks.current = {
				state: "marked",
				phase: "pending",
				withdrawal: "not-out",
			};
		}
		expect(s.status().notSent).toMatchObject({ why: "no-session" });
		// Asked for a fresh sample before the mark; every 250 ms would be 96.
		expect(b.polls).toBeGreaterThan(0);
		expect(b.polls).toBeLessThan(30);
	});
});

describe("between the rounds", () => {
	test("an operation is read and its end is seen at once", async () => {
		const b = make();
		const { s } = steering(b);
		for (let i = 0; i < 4; i++) {
			s.round(READ, null);
			for (let t = 0; t < 10; t++) await b.step(100);
		}
		const locked = b.lines.find((l) => l.event === "steer-ended");
		expect(locked?.afterMs).toBeLessThanOrEqual(700);
		expect(locks(b)).toEqual([O, X]);
		expect(s.status().radios.map((r) => r.lock)).toEqual(["owned", "owned"]);
	});
});

describe("what the observer and the registry say", () => {
	const why = async (read: RadioRead, publishing = false) => {
		const b = make();
		b.publishing = publishing;
		const { s, rounds } = steering(b);
		await rounds(6_000, read);
		expect(sent(b)).toEqual([]);
		return s.status();
	};

	test("a hotspot, and one that cannot be ruled out", async () => {
		for (const [reserved, name] of [
			[true, "hotspot"],
			[null, "hotspot-unknown"],
		] as const)
			expect(
				(
					await why({
						radios: [view("wlan0"), { ...view("wlan1"), reserved }],
						skipped: [],
					})
				).radios[1]?.unsteerable,
			).toBe(name);
	});

	test("a radio that is left out, and one that may come back", async () => {
		const read: RadioRead = {
			radios: [view("wlan0")],
			skipped: [{ ifname: "wlan1", reason: "not-admitted" }],
		};
		expect((await why(read)).radios[1]?.unsteerable).toBe("not-admitted");
		expect((await why(read, true)).waiting).toBe("admission");
	});

	test("nothing moves while the Wi-Fi client's states do not arrive", async () => {
		const b = make();
		b.connected = false;
		const { s, rounds } = steering(b);
		await rounds(6_000);
		expect(sent(b)).toEqual([]);
		expect(s.status().waiting).toBe("no-supplicant-feed");
	});
});

describe("what an earlier backend left", () => {
	async function left(): Promise<TestBox> {
		const b = make();
		const { rounds } = steering(b);
		await rounds(8_000);
		b.jobs = [];
		b.lines.length = 0;
		b.log.length = 0;
		return b;
	}

	test("is taken off at the other levels, and then nothing runs any more", async () => {
		const b = await left();
		const io = {
			...b.io,
			actuator: { ...b.io.actuator, instance: "c0ffee02" },
		};
		const sweep = createLeftoverSweep(io, (l) => b.lines.push(l));
		for (let i = 0; i < 80; i++) await b.step(100);
		expect(sent(b)).toEqual(["start-sweep clear", "start-sweep clear"]);
		expect(locks(b)).toEqual([null, null]);
		// No feed and no marks; the bus closes at the end.
		expect(b.log).toEqual([]);
		for (let i = 0; i < 1_300; i++) await b.step(100);
		expect((await sweep.done).leftover).toEqual([]);
		expect(b.log).toEqual(["bus closed"]);
		expect(b.jobs).toEqual([]);
	});

	test("before boot has asked the engine, nothing is taken off; then it is", async () => {
		const b = await left();
		b.settled = false;
		createLeftoverSweep(
			{ ...b.io, actuator: { ...b.io.actuator, instance: "c0ffee02" } },
			(l) => b.lines.push(l),
		);
		for (let i = 0; i < 80; i++) await b.step(100);
		expect(sent(b)).toEqual([]);
		expect(locks(b)).toEqual([O, X]);
		b.settled = true;
		for (let i = 0; i < 80; i++) await b.step(100);
		expect(sent(b)).toEqual(["start-sweep clear", "start-sweep clear"]);
		expect(locks(b)).toEqual([null, null]);
	});

	test("switched off before boot has asked the engine: steering ends with them on file, the sweep after takes them off", async () => {
		const b = await left();
		b.settled = false;
		// The bus answers only once it is open, as the system bus does.
		const bus = b.io.transport;
		let opened = false;
		const transport = Object.assign(Object.create(bus), {
			async connect() {
				opened = true;
				await bus.connect();
			},
			async callMethod(c: Parameters<typeof bus.callMethod>[0]) {
				if (!opened) throw new Error("not connected");
				return bus.callMethod(c);
			},
		});
		const s = createSteering(
			{
				...b.io,
				transport,
				actuator: { ...b.io.actuator, instance: "c0ffee02" },
			},
			{
				movePath: "in-bond",
				stream: () => b.stream,
				poll: async () => undefined,
				journal: (l) => b.lines.push(l),
			},
		);
		s.round(READ, null);
		await b.step(100);
		const stopped = s.stop("flag-off");
		b.settled = true;
		for (let i = 0; i < 410; i++) {
			s.round(READ, null);
			await b.step(100);
		}
		await stopped;
		expect(opened).toBe(false);
		expect(sent(b)).toEqual([]);
		expect(locks(b)).toEqual([O, X]);
		expect(ownedLeft(b.owned)).toBe(true);
		const dir = await mkdtemp(join(tmpdir(), "roaming-"));
		try {
			await writeFile(join(dir, "owned.json"), b.owned ?? "");
			await sweepLeftovers(dir, () => ({
				...b.io,
				actuator: { ...b.io.actuator, instance: "c0ffee03" },
			}));
			for (let i = 0; i < 80; i++) await b.step(100);
			expect(locks(b)).toEqual([null, null]);
			// Let it end, so the next one may start.
			for (let i = 0; i < 1_300; i++) await b.step(100);
			expect(ownedLeft(b.owned)).toBe(false);
		} finally {
			await rm(dir, { recursive: true });
		}
	});

	test("a clean stop leaves nothing to sweep at the next start", async () => {
		const b = make();
		const { s, rounds } = steering(b);
		await rounds(8_000);
		expect(ownedLeft(b.owned)).toBe(true);
		const stopped = s.stop("stop");
		for (let i = 0; i < 30; i++) await b.step(100);
		await stopped;
		expect(locks(b)).toEqual([null, null]);
		expect(ownedLeft(b.owned)).toBe(false);
	});

	test("with no NetworkManager it ends after its two minutes too", async () => {
		const b = await left();
		const sweep = createLeftoverSweep(
			{ ...b.io, actuator: { ...b.io.actuator, instance: "c0ffee02" } },
			(l) => b.lines.push(l),
		);
		Object.assign(b.nm, { owner: null });
		for (let i = 0; i < 1_300; i++) await b.step(100);
		expect(b.log).toEqual(["bus closed"]);
		expect(b.jobs).toEqual([]);
		await sweep.done;
	});

	const clearing = async (after: (b: TestBox) => void) => {
		const b = await left();
		const sweep = createLeftoverSweep(
			{ ...b.io, actuator: { ...b.io.actuator, instance: "c0ffee02" } },
			(l) => b.lines.push(l),
		);
		b.nm.afterEach = () => {
			if (locks(b)[0] !== null) return;
			b.nm.afterEach = null;
			after(b);
		};
		for (let i = 0; i < 1_300; i++) await b.step(100);
		return { b, sweep };
	};

	test("a cleared radio that does not come back does not keep it alive", async () => {
		const { b, sweep } = await clearing((x) => x.nm.startAttempt(x.r0, O));
		expect(locks(b)).toEqual([null, X]);
		expect(b.log).toEqual(["bus closed"]);
		expect(b.jobs).toEqual([]);
		await sweep.done;
	});

	test("a request that never ends is given forty seconds more", async () => {
		const b = await left();
		const sweep = createLeftoverSweep(
			{ ...b.io, actuator: { ...b.io.actuator, instance: "c0ffee02" } },
			(l) => b.lines.push(l),
		);
		b.nm.holdReapplies = true;
		for (let i = 0; i < 1_300; i++) await b.step(100);
		expect(b.nm.held).not.toEqual([]);
		expect(b.log).toEqual([]);
		for (let i = 0; i < 280; i++) await b.step(100);
		expect(b.log).toEqual([]);
		for (let i = 0; i < 40; i++) await b.step(100);
		expect(b.log).toEqual(["bus closed"]);
		expect(b.jobs).toEqual([]);
		expect((await sweep.done).leftover).not.toEqual([]);
	});

	test("the line about a look moves no timer, the others may", async () => {
		const b = await left();
		const armed: string[] = [];
		let last: string | null = null;
		const arm = spyOn(SteerLoop.prototype, "arm").mockImplementation(() => {
			if (last !== null) armed.push(last);
		});
		try {
			const sweep = createLeftoverSweep(
				{ ...b.io, actuator: { ...b.io.actuator, instance: "c0ffee02" } },
				(l) => {
					b.lines.push(l);
					last = l.event;
					queueMicrotask(() => {
						last = null;
					});
				},
			);
			for (let i = 0; i < 30; i++) await b.step(100);
			await sweep.stop();
			expect(b.lines.map((l) => l.event)).toContain("steer-look");
			expect(armed).toContain("steer-sent");
			expect(armed).not.toContain("steer-look");
			const look = b.lines.find((l) => l.event === "steer-look");
			expect(look).toMatchObject({ path: "start-sweep", op: "clear" });
		} finally {
			arm.mockRestore();
		}
	});

	test("which radios and access points it touched is in the journal file only", async () => {
		const b = await left();
		const io = {
			...b.io,
			actuator: { ...b.io.actuator, instance: "c0ffee02" },
		};
		// One of them cannot be taken off.
		b.nm.refuse = (c) => c.member === "Reapply" && c.path === b.r1.path;
		const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
			spyOn(logger, level),
		);
		const dir = await mkdtemp(join(tmpdir(), "roaming-"));
		const file = join(dir, "journal.jsonl");
		const text = () => readFile(file, "utf8");
		try {
			await writeFile(join(dir, "owned.json"), b.owned ?? "");
			await sweepLeftovers(dir, () => io);
			for (let i = 0; i < 1_300; i++) await b.step(100);
			const said = JSON.stringify(spies.flatMap((s) => s.mock.calls));
			expect(said).toContain("locks left on 1 radios");
			expect(said).not.toMatch(/([0-9a-f]{2}:){5}[0-9a-f]{2}/i);
			for (let i = 0; i < 1_000; i++) {
				if ((await text()).includes("steer-left")) break;
				await settle();
			}
			expect(await text()).toContain("steer-left");
			expect(await text()).toContain("start-sweep");
			expect(await text()).toContain(ID.wlan0?.permMac.toLowerCase() ?? "?");
			expect((await stat(file)).mode & 0o777).toBe(0o600);
		} finally {
			for (const s of spies) s.mockRestore();
			await rm(dir, { recursive: true });
		}
	});

	test("a stop in between ends it", async () => {
		const b = await left();
		const io = {
			...b.io,
			actuator: { ...b.io.actuator, instance: "c0ffee02" },
		};
		const sweep = createLeftoverSweep(io, (l) => b.lines.push(l));
		await sweep.stop();
		for (let i = 0; i < 20; i++) await b.step(100);
		// The next start finds them in the file.
		expect(sent(b)).toEqual([]);
		expect(locks(b)).toEqual([O, X]);
		expect(b.log).toEqual(["bus closed"]);
		expect(b.jobs).toEqual([]);
	});

	test("a stop while a clear is on its way lets nothing out, and names it", async () => {
		const b = await left();
		const io = {
			...b.io,
			actuator: { ...b.io.actuator, instance: "c0ffee02" },
		};
		const sweep = createLeftoverSweep(io, (l) => b.lines.push(l));
		b.nm.startAttempt(b.r1, X);
		for (let i = 0; i < 20; i++) await b.step(100);
		b.nm.finishAttempt(b.r1);
		b.nm.beforeEach = (c) => {
			if (c.member !== "Reapply") return;
			b.nm.beforeEach = null;
			void sweep.stop();
		};
		for (let i = 0; i < 20; i++) await b.step(100);
		expect(sent(b)).toEqual([]);
		expect(locks(b)).toEqual([O, X]);
		expect((await sweep.done).leftover).toHaveLength(2);
	});

	test("nothing is taken off while somebody works on Wi-Fi, and then it is", async () => {
		const b = await left();
		const release = noteWifiMutation("wifi-connect");
		const { wifiWork } = defaultSteerIo();
		let quietOver = false;
		const io = {
			...b.io,
			actuator: { ...b.io.actuator, instance: "c0ffee02" },
			wifiWork: () =>
				quietOver ? { ...wifiWork(), quiet: false } : wifiWork(),
		};
		createLeftoverSweep(io, (l) => b.lines.push(l));
		for (let i = 0; i < 40; i++) await b.step(100);
		expect(sent(b)).toEqual([]);
		release();
		// The quiet time after it is the real one.
		for (let i = 0; i < 40; i++) await b.step(100);
		expect(sent(b)).toEqual([]);
		expect(locks(b)).toEqual([O, X]);
		quietOver = true;
		for (let i = 0; i < 80; i++) await b.step(100);
		expect(locks(b)).toEqual([null, null]);
	});

	test("a request that is still out at the end is waited for", async () => {
		const b = await left();
		const io = {
			...b.io,
			actuator: { ...b.io.actuator, instance: "c0ffee02" },
		};
		b.nm.startAttempt(b.r1, X);
		createLeftoverSweep(io, (l) => b.lines.push(l));
		for (let i = 0; i < 1_120; i++) await b.step(100);
		expect(sent(b)).toEqual([]);
		b.nm.finishAttempt(b.r1);
		b.nm.holdReapplies = true;
		for (let i = 0; i < 120; i++) await b.step(100);
		expect(b.nm.held).toHaveLength(1);
		expect(b.log).toEqual([]);
		b.nm.holdReapplies = false;
		b.nm.releaseHeld();
		for (let i = 0; i < 40; i++) await b.step(100);
		expect(b.log).toEqual(["bus closed"]);
		// The other one was not asked for any more.
		expect(locks(b)).toEqual([null, X]);
	});
});

describe("the box's own parts", () => {
	test("switching roaming off is no Wi-Fi work its own sweep waits for; anyone else's is", () => {
		resetWifiMutationTokensForTests();
		const { wifiWork } = defaultSteerIo();
		const before = wifiWork();
		expect(before.quiet).toBe(false);
		const off = noteWifiMutation("roaming-off");
		expect(wifiWork()).toEqual(before);
		off();
		expect(wifiWork()).toEqual(before);
		noteWifiMutation("wifi-connect")();
		expect(wifiWork()).toEqual({
			quiet: true,
			generation: before.generation + 1,
		});
	});

	test("the process's own reads answer, and nothing is opened by building them", () => {
		const io = defaultSteerIo();
		expect(io.transport.isConnected()).toBe(false);
		const { actuator } = io;
		expect(actuator.instance).toMatch(/^[0-9a-f]{32}$/);
		expect(actuator.readProcessStart(process.pid)).toMatch(/^\d+$/);
		expect(actuator.readProcessStart(0)).toBeNull();
		expect(actuator.readProcessExe(process.pid)).toStartWith("/");
		expect(actuator.readProcessExe(0)).toBeNull();
		expect(actuator.readIfindex("lo")).toBe(1);
		expect(actuator.readIfindex("nosuch0")).toBeNull();
		// The same file by a name no interface can have.
		expect(actuator.readIfindex("../net/lo")).toBeNull();
		expect(actuator.readIfindex("./lo")).toBeNull();
		expect(actuator.readBootId()).toMatch(/^[0-9a-f-]{36}$/);
		expect(actuator.boottimeMs()).toBeGreaterThan(0);
		expect(io.monotonicMs()).toBeGreaterThan(0);
		expect(io.wifiWork().quiet).toBe(false);
		// No stream session: the list is not the sender's.
		expect(io.lists(undefined)).toEqual({ adoptedMs: null, pending: true });
	});

	test("settled follows the boot's stream reconcile hold", () => {
		const io = defaultSteerIo();
		try {
			setStreamReconcileHoldReleasedForTest(false);
			expect(io.settled()).toBe(false);
		} finally {
			setStreamReconcileHoldReleasedForTest(true);
		}
		expect(io.settled()).toBe(true);
	});
});
