import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";

import * as runner from "../helpers/run.ts";
import { RunTimeoutError } from "../helpers/run.ts";
import { getCellularStack } from "../modules/cellular/cellular-stack.ts";
import * as carrier from "../modules/modems/automatic-carrier-profile.ts";
import * as preparation from "../modules/modems/cellular-preparation.ts";
import * as bearer from "../modules/modems/dead-bearer-recovery.ts";
import type { Modem, ModemId } from "../modules/modems/mmcli.ts";
import { mmcliBinary } from "../modules/modems/mmcli.ts";
import * as activation from "../modules/modems/modem-ready-activation.ts";
import * as registration from "../modules/modems/modem-registration.ts";
import * as status from "../modules/modems/modem-status.ts";
import {
	buildModemsWireMessage,
	getCommittedModemsWireMessage,
} from "../modules/modems/modem-status.ts";
import {
	initModemUpdateLoop,
	setModemPresenceDepsForTest,
	stopModemUpdateLoop,
	whenModemUpdatesSettled,
} from "../modules/modems/modem-update-loop.ts";
import { fromMmcliModem } from "../modules/modems/modem-wire-adapters.ts";
import {
	getModem,
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import * as returns from "../modules/modems/mutation-blocks.ts";
import * as radio from "../modules/modems/radio-health-runtime.ts";
import { setModemsState } from "../modules/modems/state/modems-state-cache.ts";
import * as usagePolicy from "../modules/modems/usage-policy.ts";
import * as usbSpeed from "../modules/modems/usb-speed-preparation.ts";
import { withModemUpdateLock } from "../modules/network/state/device-lock.ts";
import type {
	IMonitorEmitter,
	MonitorEvent,
} from "../modules/network/state-types.ts";
import * as websocket from "../modules/ui/websocket-server.ts";

/*
  Three modems under the mmcli backend; ModemManager keeps listing all three,
  but every `mmcli -K -m` read of the middle one times out (an AT port that
  stopped answering, or a ModemManager worker stuck on that modem). The status
  poll is the real 30 s loop, driven by fake timers. `run` is stubbed: the two
  working modems answer at once with a new signal value on every read, and the
  hanging one rejects with the same `RunTimeoutError` the real helper raises
  when its timeout budget runs out. No hardware, no wall clock.
*/

const WORKING_A: ModemId = 0;
const HANGING: ModemId = 1;
const WORKING_C: ModemId = 2;
const ROSTER: ReadonlyArray<ModemId> = [WORKING_A, HANGING, WORKING_C];
const IFNAME: Readonly<Record<number, string>> = {
	[WORKING_A]: "wwan0",
	[HANGING]: "wwan1",
	[WORKING_C]: "wwan2",
};

/**
 * The rows under test. Other suites in the same process may leave rows of
 * their own (a lost-modem row for a netif they created), so every check asks
 * that these three are there, not that nothing else is.
 */
const OUR_IFNAMES = ROSTER.map((id) => IFNAME[id] as string);

/** The loop's cadence (`STATUS_POLL_INTERVAL_MS`); jitter is pinned to zero. */
const POLL_MS = 30_000;
/** `run`'s own default budget when a caller passes none. */
const RUN_DEFAULT_TIMEOUT_MS = 30_000;
/**
 * The most one status read may hold the poll (`STATUS_READ_TIMEOUT_MS`): a
 * `-K -m` read is ModemManager answering from its own modem object. Stated
 * here, and checked against the module below, so this file also runs on code
 * that has neither constant.
 */
const STATUS_READ_TIMEOUT_MS = 10_000;
/** Failed reads in a row before the row says so (`NOT_RESPONDING_AFTER_FAILED_READS`). */
const NOT_RESPONDING_AFTER_FAILED_READS = 2;
/** One fake second per step, so every gap below is measured to the second. */
const STEP_MS = 1_000;

class FakeMonitor implements IMonitorEmitter {
	on(_event: "monitor-event", _cb: (e: MonitorEvent) => void): void {}
	off(_event: "monitor-event", _cb: (e: MonitorEvent) => void): void {}
	start(): void {}
	stop(): void {}
}

function seededModem(id: ModemId, signal: number): Modem {
	return {
		ifname: IFNAME[id],
		name: `RM520N-GL - ${id}`,
		sim_network: "Test Carrier",
		model: "RM520N-GL",
		manufacturer: "Quectel",
		network_type: {
			supported: { "5g4g": { allowed: "4g|5g", preferred: "5g" } },
			active: "5g4g",
		},
		status: {
			connection: "connected",
			network_type: "4G",
			signal,
			roaming: false,
			network: "Test Carrier",
		},
	} as unknown as Modem;
}

function modemText(id: ModemId, signal: number): string {
	return [
		`modem.dbus-path                                 : /org/freedesktop/ModemManager1/Modem/${id}`,
		`modem.generic.device-identifier                 : hangtestdevid${id}`,
		"modem.generic.model                             : RM520N-GL",
		`modem.generic.equipment-identifier              : 00000000000000${id}`,
		`modem.generic.sim                               : /org/freedesktop/ModemManager1/SIM/${id}`,
		"modem.generic.state                             : connected",
		"modem.generic.ports.length                      : 2",
		`modem.generic.ports.value[1]                    : cdc-wdm${id} (qmi)`,
		`modem.generic.ports.value[2]                    : ${IFNAME[id]} (net)`,
		"modem.generic.supported-modes.length            : 1",
		"modem.generic.supported-modes.value[1]          : allowed: 4g, 5g; preferred: 5g",
		"modem.generic.current-modes                     : allowed: 4g, 5g; preferred: 5g",
		"modem.generic.access-technologies.length        : 1",
		"modem.generic.access-technologies.value[1]      : lte",
		`modem.generic.signal-quality.value              : ${signal}`,
		"modem.3gpp.operator-name                        : Test Carrier",
		"modem.3gpp.registration-state                   : home",
	].join("\n");
}

function listText(ids: ReadonlyArray<ModemId>): string {
	return [
		`modem-list.length : ${ids.length}`,
		...ids.map(
			(id, n) =>
				`modem-list.value[${n + 1}] : /org/freedesktop/ModemManager1/Modem/${id}`,
		),
	].join("\n");
}

interface Harness {
	/** Fake ms at which each `mmcli -K -m <id>` read answered. */
	answered: Map<ModemId, number[]>;
	/** Fake ms at which each read of the hanging modem was spawned. */
	hangSpawns: number[];
	/** Reads of the hanging modem still running, and the most at once. */
	hangInFlight: number;
	hangInFlightMax: number;
	/** Signal value the last answered read of each modem carried. */
	lastSignal: Map<ModemId, number>;
	/** Every signal value each modem's answered reads carried, in order. */
	signals: Map<ModemId, number[]>;
	/** Every answered read carries the seeded signal, so only the reason moves. */
	steady: boolean;
	/** The hanging modem answers again from here on. */
	answering: boolean;
	/** Teardown: fail every pending read of the hanging modem now, and later ones at once. */
	released: boolean;
	pendingHangs: Set<() => void>;
}

let now = 0;
let harness: Harness;
let stubbed: Array<{ mockRestore(): void }> = [];
let carrierWork: ReturnType<
	typeof spyOn<typeof carrier, "runAutomaticCarrierProfiles">
>;

type WireRow = {
	ifname?: string;
	availability_reason?: string;
	status?: { signal?: number };
};
/** Every `modems` frame broadcast to clients, in order. */
let frames: Array<Record<string, WireRow>> = [];

/** Advance fake time by `ms` and let every promise chain that woke settle. */
async function advance(ms: number): Promise<void> {
	jest.advanceTimersByTime(ms);
	now += ms;
	for (let n = 0; n < 256; n++) await Promise.resolve();
}

function installMmcli(): void {
	const nextSignal = new Map<ModemId, number>([
		[WORKING_A, 40],
		[HANGING, 20],
		[WORKING_C, 60],
	]);
	spyOn(runner, "run").mockImplementation(((
		cmd: string,
		args: ReadonlyArray<string> = [],
		opts?: runner.RunOpts,
	) => {
		if (cmd !== mmcliBinary) return Promise.resolve("");
		if (args.includes("-L")) return Promise.resolve(listText(ROSTER));
		const flag = args.indexOf("-m");
		if (flag < 0) return Promise.resolve("");
		const id = Number(args[flag + 1]);
		if (id === HANGING && !harness.answering) {
			harness.hangSpawns.push(now);
			harness.hangInFlight++;
			harness.hangInFlightMax = Math.max(
				harness.hangInFlightMax,
				harness.hangInFlight,
			);
			const budget = opts?.timeout ?? RUN_DEFAULT_TIMEOUT_MS;
			return new Promise<string>((_resolve, reject) => {
				const fail = () => {
					if (!harness.pendingHangs.delete(fail)) return;
					clearTimeout(timer);
					harness.hangInFlight--;
					reject(new RunTimeoutError(`${cmd} ${args.join(" ")}`, "", ""));
				};
				const timer = setTimeout(fail, budget);
				harness.pendingHangs.add(fail);
				if (harness.released) fail();
			});
		}
		const signal = harness.steady
			? SEEDED_SIGNAL
			: (nextSignal.get(id) ?? 50) + 1;
		nextSignal.set(id, signal);
		harness.signals.set(id, [...(harness.signals.get(id) ?? []), signal]);
		const list = harness.answered.get(id) ?? [];
		list.push(now);
		harness.answered.set(id, list);
		harness.lastSignal.set(id, signal);
		return Promise.resolve(modemText(id, signal));
	}) as typeof runner.run);
}

const SEEDED_SIGNAL = 30;

/** Forget the failed-read streaks the status refresh keeps per modem id. */
function forgetReadStreaks(): void {
	for (const id of ROSTER) registration.forgetModemStatusReads?.(id);
}

function seedRoster(): void {
	for (const id of getModemIds()) removeModem(id);
	forgetReadStreaks();
	const snapshot: Record<number, Modem> = {};
	for (const id of ROSTER) {
		const modem = seededModem(id, SEEDED_SIGNAL);
		setModem(id, modem);
		snapshot[id] = modem;
	}
	setModemsState(snapshot);
}

/** The distinct signal values the broadcast frames carried for one row, in order. */
function broadcastSignals(id: ModemId): number[] {
	const seen: number[] = [];
	for (const frame of frames) {
		const signal = frame[String(id)]?.status?.signal;
		if (signal !== undefined && seen.at(-1) !== signal) seen.push(signal);
	}
	return seen;
}

/** Carrier work that takes 45 s per run; counts how many run at once. */
function slowCarrierWork(): { peak: number } {
	const runs = { now: 0, peak: 0 };
	carrierWork.mockImplementation(() => {
		runs.now++;
		runs.peak = Math.max(runs.peak, runs.now);
		return new Promise((resolve) => {
			setTimeout(() => {
				runs.now--;
				resolve([]);
			}, 45_000);
		});
	});
	return runs;
}

/** Step fake time one second at a time until `until` (absolute fake ms). */
async function walkTo(until: number): Promise<void> {
	while (now < until) await advance(STEP_MS);
}

/** The rows a client pulls (`modems.getAll`). */
function wireRows(): WireRow[] {
	return Object.values(buildModemsWireMessage()) as WireRow[];
}

function rowFor(ifname: string) {
	return wireRows().find((row) => row.ifname === ifname);
}

function gaps(times: ReadonlyArray<number>): number[] {
	return times.slice(1).map((t, n) => t - (times[n] as number));
}

// Each test walks up to five fake minutes in one-second steps.
const TEST_TIMEOUT_MS = 60_000;

describe("one modem's mmcli reads time out next to two working modems", () => {
	beforeEach(async () => {
		jest.useFakeTimers();
		now = 0;
		jest.setSystemTime(now);
		harness = {
			answered: new Map(),
			hangSpawns: [],
			hangInFlight: 0,
			hangInFlightMax: 0,
			lastSignal: new Map(),
			signals: new Map(),
			steady: false,
			answering: false,
			released: false,
			pendingHangs: new Set(),
		};
		// `applyJitter` draws from Math.random: 0.5 is an offset of exactly zero.
		spyOn(Math, "random").mockReturnValue(0.5);
		installMmcli();
		// The poll's later steps (carrier profiles, bearer recovery, radio
		// diagnostics…) are not under test and read real files and sysfs, which
		// fake time cannot drain. They settle at once here.
		carrierWork = spyOn(
			carrier,
			"runAutomaticCarrierProfiles",
		).mockResolvedValue([]);
		stubbed = [
			spyOn(usbSpeed, "runUsbSpeedPreparation").mockResolvedValue([]),
			carrierWork,
			spyOn(preparation, "runCellularPreparation").mockResolvedValue(),
			spyOn(activation, "runModemReadyActivations").mockResolvedValue([]),
			spyOn(bearer, "runDeadBearerRecovery").mockResolvedValue([]),
			spyOn(radio, "refreshRadioHealth").mockResolvedValue(),
			spyOn(status, "broadcastRadioHealth").mockImplementation(() => {}),
			spyOn(returns, "reconcileReturnedMutationBlocks").mockResolvedValue(),
			// What is filed for a modem is not part of this scenario, and the
			// policy file is read from disk: fake time does not wait for that.
			spyOn(usagePolicy, "dropUsagePolicyPointersAtNothing").mockResolvedValue(
				false,
			),
			spyOn(usagePolicy, "carryUsagePolicyToModem").mockResolvedValue(false),
			spyOn(websocket, "broadcastMsg").mockImplementation((type, data) => {
				const modems = (data as { modems?: Record<string, WireRow> }).modems;
				if (type === "status" && modems !== undefined) frames.push(modems);
			}),
		];
		frames = [];
		seedRoster();
		// Presence is read through the stubbed `mmcli -L`; status through the real
		// `refreshModemStatus` → `mmGetModem` → `run`. Registration and udev reads
		// are not part of this scenario: all three modems are already registered.
		setModemPresenceDepsForTest({
			registerModem: async () => {},
			refreshIdPaths: async () => {},
		});
		await initModemUpdateLoop({
			monitor: new FakeMonitor(),
			autoDiscover: false,
			autoUnlock: false,
			startPoll: true,
		});
	});

	afterEach(async () => {
		stopModemUpdateLoop();
		// Fail the hanging modem's reads at once, so polls still queued drain in
		// fake seconds (their retry backoff) rather than in hung reads.
		harness.released = true;
		for (const fail of [...harness.pendingHangs]) fail();
		let settled = false;
		void whenModemUpdatesSettled().then(() => {
			settled = true;
		});
		for (let n = 0; n < 600 && !settled; n++) {
			for (const fail of [...harness.pendingHangs]) fail();
			await advance(STEP_MS);
		}
		expect(settled).toBe(true);
		setModemPresenceDepsForTest(null);
		for (const stub of stubbed) stub.mockRestore();
		stubbed = [];
		spyOn(runner, "run").mockRestore();
		spyOn(Math, "random").mockRestore();
		jest.useRealTimers();
	}, TEST_TIMEOUT_MS);

	afterAll(() => {
		for (const id of getModemIds()) removeModem(id);
		forgetReadStreaks();
		setModemsState({});
	});

	test(
		"the harness runs the mmcli backend's rows, not D-Bus views",
		() => {
			const stack = getCellularStack();
			expect(stack.backend === "dbus" && stack.ready && !stack.degraded).toBe(
				false,
			);
			expect(wireRows().map((row) => row.ifname)).toEqual(
				expect.arrayContaining(OUR_IFNAMES),
			);
			// The constants this file states are the module's own.
			expect(registration.STATUS_READ_TIMEOUT_MS).toBe(STATUS_READ_TIMEOUT_MS);
			expect(registration.NOT_RESPONDING_AFTER_FAILED_READS).toBe(
				NOT_RESPONDING_AFTER_FAILED_READS,
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"the modem list keeps all three rows for five minutes",
		async () => {
			for (let t = 0; t < 5 * 60_000; t += STEP_MS) {
				await advance(STEP_MS);
				expect(wireRows().map((row) => row.ifname)).toEqual(
					expect.arrayContaining(OUR_IFNAMES),
				);
				// The last committed message is this loop's once it has broadcast.
				const committed = Object.values(
					getCommittedModemsWireMessage(),
				) as WireRow[];
				if (frames.length > 0) {
					expect(committed.map((row) => row.ifname)).toEqual(
						expect.arrayContaining(OUR_IFNAMES),
					);
				}
			}
			expect(getModem(HANGING)).toBeDefined();
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"the working modems refresh on the 30 s cadence while the third hangs",
		async () => {
			for (let t = 0; t < 5 * 60_000; t += STEP_MS) await advance(STEP_MS);

			for (const id of [WORKING_A, WORKING_C]) {
				const times = harness.answered.get(id) ?? [];
				// Ticks at 30 s, 60 s … 300 s: ten polls, one read each.
				expect(times.length).toBeGreaterThanOrEqual(9);
				for (const gap of gaps(times)) {
					expect(gap).toBeLessThanOrEqual(POLL_MS + STEP_MS);
				}
				// …and every answer reaches clients, in order, not only the registry.
				// The poll publishes once all its reads settled, so an answer goes out
				// at most one status budget after it came in.
				await walkTo(now + STATUS_READ_TIMEOUT_MS + STEP_MS);
				expect(broadcastSignals(id)).toEqual(harness.signals.get(id) ?? []);
				expect(rowFor(IFNAME[id] as string)?.status?.signal).toBe(
					harness.lastSignal.get(id),
				);
			}
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"carrier work slower than a tick does not slow the status reads",
		async () => {
			// The steps after the status read run outside the lock and can outlast
			// a tick: their own reads of the hung modem have no short budget.
			const carrierRuns = slowCarrierWork();
			await walkTo(5 * 60_000);

			for (const id of [WORKING_A, WORKING_C]) {
				const times = harness.answered.get(id) ?? [];
				expect(times.length).toBeGreaterThanOrEqual(9);
				for (const gap of gaps(times)) {
					expect(gap).toBeLessThanOrEqual(POLL_MS + STEP_MS);
				}
			}
			// …and the slow work itself never runs twice at once.
			expect(carrierRuns.peak).toBe(1);
			expect(carrierWork.mock.calls.length).toBeGreaterThan(1);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"a roster read that throws beside slow carrier work is handled, and the poll goes on",
		async () => {
			// A tick whose status half starts while the previous tick's carrier work
			// still runs: its failure must be handled when it happens, not only once
			// the earlier work settles.
			slowCarrierWork();
			let lists = 0;
			setModemPresenceDepsForTest({
				registerModem: async () => {},
				refreshIdPaths: async () => {},
				listModems: async () => {
					lists++;
					if (lists === 2) throw new Error("roster read failed");
					return [...ROSTER];
				},
			});
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => {
				unhandled.push(reason);
			};
			process.on("unhandledRejection", onUnhandled);
			try {
				while (now < 3 * 60_000) {
					await advance(STEP_MS);
					// A real event-loop turn, where an unhandled rejection is reported.
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
			} finally {
				process.off("unhandledRejection", onUnhandled);
			}
			expect(lists).toBeGreaterThan(2);
			expect(unhandled).toEqual([]);
			const later = (harness.answered.get(WORKING_A) ?? []).filter(
				(t) => t > 3 * POLL_MS,
			);
			expect(later.length).toBeGreaterThan(0);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"reads of the hanging modem never pile up behind each other",
		async () => {
			for (let t = 0; t < 5 * 60_000; t += STEP_MS) await advance(STEP_MS);

			expect(harness.hangSpawns.length).toBeGreaterThan(0);
			expect(harness.hangInFlightMax).toBe(1);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"a configuration save queued during the hang still runs",
		async () => {
			// Let the first poll start its reads, then queue on the modem update lock
			// the way `modems.configure` and the SIM PIN unlock do. The lock keeps ONE
			// trailing callback: a later poll tick queued behind a hung poll replaced
			// this one, and the save answered `device_busy` without ever running.
			await advance(POLL_MS + STEP_MS);
			const queuedAt = now;
			let ranAt: number | undefined;
			void withModemUpdateLock(async () => {
				ranAt = now;
			});
			for (let t = 0; t < 2 * POLL_MS && ranAt === undefined; t += STEP_MS) {
				await advance(STEP_MS);
			}
			expect(ranAt).toBeDefined();
			// At most one bounded status read stands in front of it.
			expect((ranAt as number) - queuedAt).toBeLessThanOrEqual(
				STATUS_READ_TIMEOUT_MS + STEP_MS,
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"the hanging modem's row says it is not responding, and clears when it answers",
		async () => {
			const hungRow = () => rowFor(IFNAME[HANGING] as string);
			// Every answered read repeats the seeded signal, so a frame below can
			// only come from the reason itself changing.
			harness.steady = true;
			// Ticks at 30 s and 60 s; each read of the hung modem fails after the
			// status budget, at 40 s and 70 s.
			const firstFailure = POLL_MS + STATUS_READ_TIMEOUT_MS;
			const secondFailure = 2 * POLL_MS + STATUS_READ_TIMEOUT_MS;
			await walkTo(firstFailure + STEP_MS);
			expect(harness.hangSpawns).toHaveLength(1);
			// One failed read is not yet a claim.
			expect(hungRow()?.availability_reason).toBeUndefined();
			await walkTo(secondFailure - STEP_MS);
			expect(hungRow()?.availability_reason).toBeUndefined();
			const framesBefore = frames.length;
			// The second failed read in a row: the row stays and says so.
			await walkTo(secondFailure + STEP_MS);
			expect(harness.hangSpawns).toHaveLength(
				NOT_RESPONDING_AFTER_FAILED_READS,
			);
			expect(hungRow()?.availability_reason).toBe("modem_not_responding");
			expect(hungRow()?.status?.signal).toBe(SEEDED_SIGNAL);
			expect(frames.length).toBe(framesBefore + 1);
			expect(frames.at(-1)?.[String(HANGING)]?.availability_reason).toBe(
				"modem_not_responding",
			);
			// The working rows carry no such claim.
			expect(rowFor(IFNAME[WORKING_A] as string)?.availability_reason).toBe(
				undefined,
			);
			expect(rowFor(IFNAME[WORKING_C] as string)?.availability_reason).toBe(
				undefined,
			);

			// ModemManager answers for it again: the 90 s tick clears the claim, and
			// the frame that carries the change clears it in a status-only row too.
			harness.answering = true;
			const framesMarked = frames.length;
			await walkTo(3 * POLL_MS + STEP_MS);
			expect(hungRow()?.availability_reason ?? "").toBe("");
			expect(frames.length).toBe(framesMarked + 1);
			const last = frames.at(-1)?.[String(HANGING)];
			expect(last).toBeDefined();
			expect(last && "availability_reason" in last).toBe(true);
			expect(last?.availability_reason).toBe("");
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"every modems frame a client receives carries all three rows",
		async () => {
			for (let t = 0; t < 5 * 60_000; t += STEP_MS) await advance(STEP_MS);
			expect(frames.length).toBeGreaterThan(0);
			for (const frame of frames) {
				expect(Object.keys(frame)).toEqual(
					expect.arrayContaining(ROSTER.map(String)),
				);
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("the not-responding reason beside the HiMi router reason", () => {
	function himi(notResponding: boolean | undefined): Modem {
		const modem = seededModem(HANGING, SEEDED_SIGNAL);
		return {
			...modem,
			status: {
				...modem.status,
				himi_ufi_router: true,
				connection: "disconnected",
			},
			data_connection_failed: true,
			...(notResponding !== undefined ? { not_responding: notResponding } : {}),
		} as unknown as Modem;
	}
	const reason = (modem: Modem) =>
		fromMmcliModem(HANGING, modem).additive?.availability_reason;

	test("a modem that stopped answering says so, whatever it last reported", () => {
		expect(reason(himi(undefined))).toBe("himi_ufi_router");
		expect(reason(himi(true))).toBe("modem_not_responding");
	});

	test("once it answers again, the last reported reason stands", () => {
		expect(reason(himi(false))).toBe("himi_ufi_router");
		expect(reason(seededModem(HANGING, SEEDED_SIGNAL))).toBeUndefined();
		expect(
			reason({ ...seededModem(HANGING, SEEDED_SIGNAL), not_responding: false }),
		).toBe("");
	});
});
