import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { logger } from "../../helpers/logger.ts";
import {
	isLinkTeardownPending,
	resetLinkTeardownPendingForTest,
	setLinkTeardownPending,
} from "../network/link-teardown-pending.ts";
import {
	UplinkHealthEngine,
	type UplinkHealthOutcome,
	type UplinkHealthRecord,
} from "../network/uplink-health/model.ts";
import { setForwardActive } from "../streaming/forward-activity.ts";
import {
	countStartedStream,
	currentLifecycleHolder,
	isModemMutationHeld,
	LINK_TEARDOWN_MAX_HOLD_MS,
	type LifecycleLease,
	linkTeardownSettled,
	resetLifecycleInterlock,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
	tryAcquireModemRestartKey,
} from "../streaming/lifecycle-admission.ts";
import type { LinkCarryingState } from "../streaming/link-progress.ts";
import { resetRecoveryBarrier } from "../streaming/recovery-barrier.ts";
import type { DisruptiveActionDecision } from "../system/disruptive-action-gate.ts";
import {
	isDisruptiveActionPending,
	reserveDisruptiveAction,
	resetDisruptiveActionReservationForTest,
} from "../system/disruptive-action-reservation.ts";
import type { DataPathCheckCause } from "./data-path-check.ts";
import {
	carryDataPathLost,
	checkAfterStreamSample,
	checkExpired,
	DATA_CHECK_BOUND_MS,
	DATA_CHECK_SETTLE_MS,
	type DataPathCheck,
	DEAD_BEARER_AFTER_DIAL_MS,
	DEAD_BEARER_ALONE_HOLD_MS,
	DEAD_BEARER_HOLD_MS,
	DEAD_BEARER_MAX_HOLD_RESTARTS,
	DEAD_BEARER_MIN_FAILURES,
	type DeadBearerDeps,
	type DeadBearerInput,
	type DeadBearerMemory,
	dataPathLost,
	dataPathStillLost,
	decideDeadBearer,
	MODEM_MANAGER_RESTART_TIMEOUT_MS,
	type ModemManagerRestartResult,
	type NmDeviceState,
	refreshDataPathLost,
	restartModemManagerUnderGate,
	runDeadBearerRecovery,
	runningDataPathCheck,
	seedPendingTeardowns,
	setDeadBearerDepsForTest,
	watchDataPathHealth,
} from "./dead-bearer-recovery.ts";
import {
	getModem,
	getModemIds,
	type Modem,
	removeModem,
	setModem,
} from "./modems-state.ts";
import { withBackgroundModemLease } from "./mutation-lease.ts";

const UUID = "9b0c1f3e-4f4f-4a51-9a51-3a0d1b7e2c11";
const KEY = "platform-xhci-hcd.0.auto-usb-0:1.4";
const WALL = 1_800_000_000_000;

function record(
	partial: Partial<UplinkHealthRecord> & Pick<UplinkHealthRecord, "state">,
	wall = WALL,
): UplinkHealthRecord {
	return {
		iface: "wwan0",
		kind: "cellular",
		weight: partial.state === "up" ? 100 : 0,
		lastTransition: wall,
		staleAt: wall + 15_000,
		// An `up` record is one probes have earned, unless a test says otherwise.
		probes: {
			successes: partial.state === "up" ? 5 : 0,
			failures: partial.state === "down" ? DEAD_BEARER_MIN_FAILURES : 0,
		},
		signals: {},
		...(partial.state === "down" ? { reason: "probe_failed" as const } : {}),
		...partial,
	};
}

function input(
	now: number,
	overrides: Partial<DeadBearerInput> = {},
	memory: DeadBearerMemory = { reconnects: 0 },
): DeadBearerInput {
	return {
		now,
		record: record({ state: "down" }),
		otherUplinkUp: true,
		owned: true,
		nativeAnswers: false,
		stream: "idle",
		nmState: "100",
		mmState: "connected",
		lastDial: undefined,
		streamCycle: 0,
		memory,
		...overrides,
	};
}

/** Feed the same input every 10 s; returns the times a reconnect was decided. */
function run(
	from: number,
	until: number,
	overrides: (now: number) => Partial<DeadBearerInput> = () => ({}),
	start: DeadBearerMemory = { reconnects: 0 },
): { times: number[]; memory: DeadBearerMemory } {
	let memory = start;
	const times: number[] = [];
	for (let now = from; now <= until; now += 10_000) {
		const decision = decideDeadBearer(input(now, overrides(now), memory));
		memory = decision.memory;
		if (decision.action === "reconnect") times.push(now);
	}
	return { times, memory };
}

describe("decideDeadBearer", () => {
	test("the hold counts from the first outage this module saw, on the monotonic clock", () => {
		// A wall-clock lastTransition far in the past must not skip the hold.
		const stale = { record: record({ state: "down", lastTransition: 0 }) };
		const first = decideDeadBearer(input(1_000, stale));
		expect(first.action).toBe("wait");
		expect(first.memory.downSince).toBe(1_000);
		expect(
			decideDeadBearer(
				input(1_000 + DEAD_BEARER_HOLD_MS - 1, stale, first.memory),
			).action,
		).toBe("wait");
		expect(
			decideDeadBearer(input(1_000 + DEAD_BEARER_HOLD_MS, stale, first.memory))
				.action,
		).toBe("reconnect");
	});

	test("with no independent uplink up the hold is five minutes", () => {
		const alone = () => ({ otherUplinkUp: false });
		expect(run(0, DEAD_BEARER_ALONE_HOLD_MS - 10_000, alone).times).toEqual([]);
		expect(run(0, DEAD_BEARER_ALONE_HOLD_MS, alone).times).toEqual([
			DEAD_BEARER_ALONE_HOLD_MS,
		]);
	});

	test("a link carrying the stream is never reconnected, however long health reads down", () => {
		expect(run(0, 3_600_000, () => ({ stream: "carrying" })).times).toEqual([]);
	});

	test("while streaming, unknown link traffic never reconnects", () => {
		expect(run(0, 3_600_000, () => ({ stream: "unknown" })).times).toEqual([]);
	});

	test("while streaming, a link the sender reports as carrying nothing is reconnected after the hold", () => {
		expect(
			run(0, DEAD_BEARER_HOLD_MS, () => ({ stream: "not_carrying" })).times,
		).toEqual([DEAD_BEARER_HOLD_MS]);
	});

	for (const between of ["carrying", "unknown"] as const) {
		test(`the outage restarts when the link's traffic reads ${between} in between`, () => {
			const { times } = run(0, 130_000, (now) => ({
				stream: now === 50_000 ? between : "not_carrying",
			}));
			// Seen again at 60 s, so the 60 s hold ends at 120 s, not at 60 s.
			expect(times).toEqual([120_000]);
		});
	}

	test("fewer consecutive probe failures than the minimum never reconnect", () => {
		const few = () => ({
			record: record({
				state: "down",
				probes: { successes: 0, failures: DEAD_BEARER_MIN_FAILURES - 1 },
			}),
		});
		expect(run(0, 3_600_000, few).times).toEqual([]);
	});

	for (const [name, overrides] of [
		["a manual profile", { owned: false }],
		[
			"a translated modem whose native IPv6 still answers",
			{ nativeAnswers: true },
		],
		[
			"address loss",
			{ record: record({ state: "down", reason: "definitive_loss" }) },
		],
		[
			"a captive portal",
			{ record: record({ state: "down", reason: "captive_portal" }) },
		],
		[
			"passive congestion",
			{ record: record({ state: "degraded", reason: "passive_congestion" }) },
		],
		["no record", { record: undefined }],
		["a bearer already down", { nmState: "30" }],
		["a bearer activating", { nmState: "50" }],
		["an unreadable NetworkManager state", { nmState: undefined }],
		["a modem searching", { mmState: "searching" }],
		// ModemManager keeps the session, and "connected", while it searches.
		["a connected modem without a network", { registration: "searching" }],
	] as const) {
		test(`${name} never reconnects`, () => {
			expect(
				run(0, 3_600_000, () => overrides as Partial<DeadBearerInput>).times,
			).toEqual([]);
		});
	}

	test("the hold starts once the modem has a network again", () => {
		const { times } = run(0, 300_000 + DEAD_BEARER_HOLD_MS, (now) => ({
			registration: now >= 40_000 && now < 300_000 ? "searching" : "home",
		}));
		expect(times).toEqual([300_000 + DEAD_BEARER_HOLD_MS]);
	});

	test("the hold starts once the modem has a network again, also past the cap on its restarts", () => {
		// Unknown traffic restarts the hold three times, then keeps its age.
		const { times } = run(0, 200_000, (now) => {
			const gap = now >= 70_000 && now < 120_000;
			const unknown = gap || [10_000, 30_000, 50_000].includes(now);
			return {
				stream: unknown ? "unknown" : "not_carrying",
				registration: gap ? "searching" : "home",
			};
		});
		expect(times).toEqual([120_000 + DEAD_BEARER_HOLD_MS]);
	});

	test.each(["home", "roaming", "unknown", undefined])(
		"a registration that reads %s puts nothing off",
		(registration) => {
			expect(
				run(0, DEAD_BEARER_HOLD_MS, () => ({ registration })).times,
			).toEqual([DEAD_BEARER_HOLD_MS]);
		},
	);

	test("no reconnect within a minute of any dial of the same modem", () => {
		const dialledAt = DEAD_BEARER_HOLD_MS - 10_000;
		const { times } = run(0, 160_000, () => ({ lastDial: dialledAt }));
		expect(times).toEqual([dialledAt + DEAD_BEARER_AFTER_DIAL_MS]);
	});

	test("reconnects are spaced at least 60, 120, 240, 480, then 900 s apart", () => {
		const { times } = run(0, 4 * 3_600_000);
		const gaps = times
			.slice(1)
			.map((time, index) => time - (times[index] ?? 0));
		// After a reconnect the outage has to be seen again for the 60 s hold, so
		// the first gap is one poll longer than the spacing alone.
		expect(gaps[0]).toBe(70_000);
		expect(gaps.slice(1, 5)).toEqual([120_000, 240_000, 480_000, 900_000]);
		for (const gap of gaps.slice(5)) expect(gap).toBe(900_000);
	});

	test("five minutes up reset the spacing; a shorter spell does not", () => {
		const grown: DeadBearerMemory = { reconnects: 4, lastReconnect: 0 };
		const up = () => ({ record: record({ state: "up" }) });
		const short = run(10_000, 120_000, up, grown).memory;
		expect(short.reconnects).toBe(4);
		const long = run(10_000, 320_000, up, grown).memory;
		expect(long.reconnects).toBe(0);
		expect(run(400_000, 460_000, () => ({}), long).times).toEqual([460_000]);
	});
});

describe("the data-path check after a change this backend made", () => {
	const check = (
		cause: DataPathCheckCause = "network-type",
		since = 0,
	): DataPathCheck => ({ cause, since });

	/**
	 * Feed a dead path every 10 s and apply each step as the runner does;
	 * returns what was decided, and when.
	 */
	function steps(
		until: number,
		overrides: Partial<DeadBearerInput> = {},
		start: DataPathCheck = check(),
	): string[] {
		let memory: DeadBearerMemory = { reconnects: 0 };
		let running: DataPathCheck | undefined = start;
		let lastDial: number | undefined;
		const out: string[] = [];
		for (let now = 0; now <= until; now += 10_000) {
			// A failed round every 5 s, as health counts them.
			const failures = DEAD_BEARER_MIN_FAILURES + now / 5_000;
			const decision = decideDeadBearer(
				input(
					now,
					{
						owned: false,
						lastDial,
						record: record({
							state: "down",
							probes: { successes: 0, failures },
						}),
						...overrides,
						...(running ? { check: running } : {}),
					},
					memory,
				),
			);
			memory = decision.memory;
			if (decision.action === "reconnect" && running) {
				running = { ...running, reconnectedAt: now, stepFailures: failures };
				lastDial = now;
				out.push(`reconnect ${now}`);
			} else if (decision.action === "restart_modem_manager" && running) {
				running = {
					...running,
					modemManagerRestartedAt: now,
					stepFailures: failures,
				};
				lastDial = now;
				out.push(`restart ModemManager ${now}`);
			} else if (decision.action === "reconnect") {
				out.push(`unchecked reconnect ${now}`);
			}
			if (decision.verdict !== undefined) {
				out.push(`${decision.verdict} ${now}`);
				running = undefined;
			}
		}
		return out;
	}

	test("a manual profile is left alone without a check, and recovered under one", () => {
		expect(decideDeadBearer(input(600_000, { owned: false })).reason).toBe(
			"nobody keeps the profile up, or it is not known to have worked",
		);
		expect(steps(60_000)).toEqual(["reconnect 50000"]);
	});

	test("while a stream runs a check takes no step on a manual profile, and holds again once it has ended", () => {
		const streamed = (now: number, memory?: DeadBearerMemory) =>
			decideDeadBearer(
				input(
					now,
					{ owned: false, check: check(), stream: "not_carrying" },
					memory,
				),
			);
		const first = streamed(600_000);
		expect(first.action).toBe("wait");
		expect(first.reason).toBe("a stream runs");
		const last = streamed(900_000, first.memory);
		expect(last.action).toBe("wait");
		// The stream has ended: the time under it is no part of the hold.
		const after = (now: number) =>
			decideDeadBearer(
				input(now, { owned: false, check: check() }, last.memory),
			).action;
		expect(after(900_000 + DATA_CHECK_SETTLE_MS - 1)).toBe("wait");
		expect(after(900_000 + DATA_CHECK_SETTLE_MS)).toBe("reconnect");
	});

	test("while a stream runs a profile CeraUI set up is recovered as without a check", () => {
		const streamed = (now: number, withCheck: boolean) => {
			const overrides: Partial<DeadBearerInput> = {
				stream: "not_carrying",
				...(withCheck ? { check: check() } : {}),
			};
			const first = decideDeadBearer(input(0, overrides));
			return decideDeadBearer(input(now, overrides, first.memory));
		};
		// The check's shorter hold does not apply under a stream.
		for (const now of [DATA_CHECK_SETTLE_MS, DEAD_BEARER_HOLD_MS]) {
			const checked = streamed(now, true);
			const plain = streamed(now, false);
			expect(checked.action).toBe(plain.action);
			expect(checked.reason).toBe(plain.reason);
		}
		expect(streamed(DATA_CHECK_SETTLE_MS, true).action).toBe("wait");
	});

	test("a record gone stale is no outage for a check", () => {
		const stale = (recordFresh: boolean) =>
			decideDeadBearer(
				input(
					600_000,
					{ owned: false, check: check(), recordFresh },
					{ reconnects: 0, downSince: 0, cycle: 0 },
				),
			);
		expect(stale(true).action).toBe("reconnect");
		expect(stale(false).action).toBe("none");
	});

	test("a dead path gets one reconnect, then one ModemManager restart, then the check fails", () => {
		// Each step starts a hold of the settle time from its own time; nothing
		// follows the verdict.
		expect(steps(900_000)).toEqual([
			"reconnect 50000",
			"restart ModemManager 100000",
			"failed 150000",
		]);
	});

	test("the hold after a step counts from the step, not from the poll that saw the outage again", () => {
		// The reconnect swapped the interface: the outage record is back only
		// some polls later.
		const after = (now: number) =>
			decideDeadBearer(
				input(
					now,
					{
						owned: false,
						lastDial: 60_000,
						check: { ...check(), reconnectedAt: 60_000 },
					},
					{ reconnects: 1, lastReconnect: 60_000 },
				),
			);
		expect(after(60_000 + DATA_CHECK_SETTLE_MS - 1)).toMatchObject({
			action: "wait",
		});
		expect(after(60_000 + DATA_CHECK_SETTLE_MS)).toMatchObject({
			action: "restart_modem_manager",
		});
	});

	test("failures from before a step are no outage after it", () => {
		// The reconnect went out at 60 s with twelve failed rounds on the link.
		const after = (failures: number) =>
			decideDeadBearer(
				input(
					200_000,
					{
						owned: false,
						lastDial: 60_000,
						record: record({
							state: "down",
							probes: { successes: 0, failures },
						}),
						check: { ...check(), reconnectedAt: 60_000, stepFailures: 12 },
					},
					{ reconnects: 1, lastReconnect: 60_000 },
				),
			).action;
		// The same count, or a few more: the session after the step has not
		// been failing for a whole outage yet (a modem that only just
		// registered again must not get ModemManager restarted under it).
		expect(after(12)).toBe("none");
		expect(after(12 + DEAD_BEARER_MIN_FAILURES - 1)).toBe("none");
		expect(after(12 + DEAD_BEARER_MIN_FAILURES)).toBe("restart_modem_manager");
		// The interface went away with the step, so the count began again.
		expect(after(DEAD_BEARER_MIN_FAILURES - 1)).toBe("none");
		expect(after(DEAD_BEARER_MIN_FAILURES)).toBe("restart_modem_manager");
	});

	test("the first hold counts from when health read the path down", () => {
		const first = (downFor: number) =>
			decideDeadBearer(input(30_000, { owned: false, check: check(), downFor }))
				.action;
		expect(first(DATA_CHECK_SETTLE_MS - 1)).toBe("wait");
		expect(first(DATA_CHECK_SETTLE_MS)).toBe("reconnect");
		// Without a check the hold starts at the poll that first saw the outage.
		expect(decideDeadBearer(input(30_000, { downFor: 600_000 })).action).toBe(
			"wait",
		);
	});

	test("a stream admitted during the hold after a step restarts it from now", () => {
		const decision = decideDeadBearer(
			input(
				120_000,
				{
					owned: false,
					streamCycle: 1,
					check: { ...check(), reconnectedAt: 60_000 },
				},
				{ reconnects: 1, lastReconnect: 60_000, downSince: 60_000, cycle: 0 },
			),
		);
		expect(decision).toMatchObject({
			action: "wait",
			reason: "outage shorter than the hold",
		});
		expect(decision.memory.downSince).toBe(120_000);
	});

	test("the hold is the same when this modem is the only uplink", () => {
		expect(steps(60_000, { otherUplinkUp: false })).toEqual([
			"reconnect 50000",
		]);
	});

	test("the steps are named for what came before them", () => {
		const at = (running: DataPathCheck) =>
			decideDeadBearer(
				input(
					60_000,
					{ check: running },
					{ reconnects: 0, downSince: 0, cycle: 0 },
				),
			);
		expect(at(check("network-type")).reason).toBe(
			"no data after a network type change",
		);
		expect(at(check("module-restart")).reason).toBe(
			"no data after a module restart",
		);
		expect(at({ ...check(), reconnectedAt: 0 })).toMatchObject({
			action: "restart_modem_manager",
			reason: "no data after a network type change and a reconnect",
		});
		expect(
			at({ ...check(), reconnectedAt: 0, modemManagerRestartedAt: 0 }),
		).toMatchObject({ action: "none", verdict: "failed" });
	});

	test("a link carrying the stream is never touched, check or not", () => {
		expect(steps(900_000, { stream: "carrying" })).toEqual([]);
		expect(steps(900_000, { stream: "unknown" })).toEqual([]);
	});

	test("the check passes on a link that reads up once the settle has gone by", () => {
		const up = (now: number, running: DataPathCheck, fresh = true) =>
			decideDeadBearer(
				input(now, {
					record: record({ state: "up" }),
					recordFresh: fresh,
					check: running,
				}),
			).verdict;
		// The record from before the change still reads up for a few rounds.
		expect(up(DATA_CHECK_SETTLE_MS - 1, check())).toBeUndefined();
		expect(up(DATA_CHECK_SETTLE_MS, check())).toBe("passed");
		// A step restarts the settle.
		const stepped = { ...check(), reconnectedAt: 60_000 };
		expect(up(60_000 + DATA_CHECK_SETTLE_MS - 1, stepped)).toBeUndefined();
		expect(up(60_000 + DATA_CHECK_SETTLE_MS, stepped)).toBe("passed");
		// A record past its lease is no evidence.
		expect(up(600_000, check(), false)).toBeUndefined();
		// Nor is the `up` a new interface's record starts with: no probe has
		// got through, and its first failed rounds leave it `up`.
		for (const failures of [0, 2])
			expect(
				decideDeadBearer(
					input(600_000, {
						record: record({
							state: "up",
							probes: { successes: 0, failures },
						}),
						check: check(),
					}),
				).verdict,
			).toBeUndefined();
		// No check, no verdict.
		expect(
			decideDeadBearer(input(600_000, { record: record({ state: "up" }) }))
				.verdict,
		).toBeUndefined();
	});

	test("a check never passes while a stream runs", () => {
		// Under a stream health counts the sender's row as its probe, so the
		// record reads up with successes whatever the bearer does.
		const up = (stream: DeadBearerInput["stream"]) =>
			decideDeadBearer(
				input(600_000, {
					owned: false,
					record: record({
						state: "up",
						probes: { successes: 39, failures: 0 },
					}),
					stream,
					check: check(),
				}),
			);
		for (const stream of ["carrying", "not_carrying", "unknown"] as const)
			expect(up(stream)).toMatchObject({ action: "none", reason: "link up" });
		for (const stream of ["carrying", "not_carrying", "unknown"] as const)
			expect(up(stream).verdict).toBeUndefined();
		expect(up("idle").verdict).toBe("passed");
	});

	test("the settle starts again at the last poll that saw a stream", () => {
		// The stream has ended, and the record still holds the successes it
		// counted under it: the first probe of its own has not come back yet.
		const after = (now: number, streamAt: number) =>
			decideDeadBearer(
				input(now, {
					owned: false,
					record: record({
						state: "up",
						probes: { successes: 39, failures: 0 },
					}),
					check: { ...check(), streamAt },
				}),
			).verdict;
		expect(after(600_000, 600_000)).toBeUndefined();
		expect(after(600_000 + DATA_CHECK_SETTLE_MS - 1, 600_000)).toBeUndefined();
		expect(after(600_000 + DATA_CHECK_SETTLE_MS, 600_000)).toBe("passed");
		// A step after the stream counts from the step.
		const stepped = decideDeadBearer(
			input(700_000 + DATA_CHECK_SETTLE_MS - 1, {
				owned: false,
				record: record({ state: "up" }),
				check: { ...check(), streamAt: 600_000, reconnectedAt: 700_000 },
			}),
		);
		expect(stepped.verdict).toBeUndefined();
	});

	test("a poll notes a stream that runs, one that just ended and one that came and went", () => {
		const sample = (running: DataPathCheck, now: number, streaming: boolean) =>
			checkAfterStreamSample(running, { now, streaming, streamCycle: 0 });
		const armed: DataPathCheck = { ...check(), streamCycle: 0 };
		// No stream: nothing to note.
		expect(sample(armed, 30_000, false)).toEqual(armed);
		const under = sample(armed, 30_000, true);
		expect(under).toMatchObject({ streamAt: 30_000, streamRan: true });
		expect(sample(under, 60_000, true).streamAt).toBe(60_000);
		// The first poll without it: the stream ran until some time before now.
		const ended = sample(sample(under, 60_000, true), 90_000, false);
		expect(ended.streamAt).toBe(90_000);
		expect(ended.streamRan).toBeUndefined();
		expect(sample(ended, 120_000, false).streamAt).toBe(90_000);
		// Started and gone between two polls.
		const idle = (running: DataPathCheck, now: number) =>
			checkAfterStreamSample(running, {
				now,
				streaming: false,
				streamCycle: 1,
			});
		const between = idle(armed, 30_000);
		expect(between).toMatchObject({ streamAt: 30_000, streamCycle: 1 });
		// The poll after it counts too, as after a stream that was seen running,
		// and the one after that does not.
		expect(between.streamRan).toBe(true);
		const after = idle(between, 60_000);
		expect(after.streamAt).toBe(60_000);
		expect(after.streamRan).toBeUndefined();
		expect(idle(after, 90_000).streamAt).toBe(60_000);
	});

	test("a dead path's hold starts again at the last look that saw a stream", () => {
		// Down for ten minutes under a stream that has just ended. The check
		// took no step under it.
		const dead = (now: number, streamAt: number | undefined) =>
			decideDeadBearer(
				input(
					now,
					{
						owned: false,
						downFor: 600_000,
						check: {
							...check(),
							...(streamAt === undefined ? {} : { streamAt }),
						},
					},
					{ reconnects: 0, downSince: 100_000, cycle: 0 },
				),
			);
		expect(dead(700_000, 700_000)).toMatchObject({ action: "wait" });
		expect(dead(700_000 + DATA_CHECK_SETTLE_MS - 1, 700_000).action).toBe(
			"wait",
		);
		expect(dead(700_000 + DATA_CHECK_SETTLE_MS, 700_000).action).toBe(
			"reconnect",
		);
		// The hold it waits out is remembered from the stream's end.
		expect(dead(700_000, 700_000).memory.downSince).toBe(700_000);
		// Without a stream the outage's own age counts, as before.
		expect(dead(700_000, undefined).action).toBe("reconnect");
	});

	test("the bound does not run out under a stream, and counts again from its end", () => {
		expect(checkExpired(check(), DATA_CHECK_BOUND_MS)).toBe(false);
		expect(checkExpired(check(), DATA_CHECK_BOUND_MS + 1)).toBe(true);
		// Polled every 30 s under a stream of two hours.
		let running: DataPathCheck = { ...check(), streamCycle: 1 };
		const ended = 7_200_000;
		for (let now = 0; now <= ended; now += 30_000) {
			running = checkAfterStreamSample(running, {
				now,
				streaming: now < ended,
				streamCycle: 1,
			});
			expect(checkExpired(running, now)).toBe(false);
		}
		expect(running.streamAt).toBe(ended);
		expect(checkExpired(running, ended + DATA_CHECK_BOUND_MS)).toBe(false);
		expect(checkExpired(running, ended + DATA_CHECK_BOUND_MS + 1)).toBe(true);
	});

	describe("a bearer that dies under a stream, replayed from a measured run", () => {
		/*
		  Measured on a ROCK 5B+ with a cellular modem and Ethernet in the bond. A
		  network-type write under a running stream left the bearer dead, with
		  ModemManager and NetworkManager both reading connected on a manual
		  profile. The check was armed at the next poll (time 0 here). Health
		  counted the sender's row for the dead link as a success every 5 s, 39
		  in all, until the Stop 187 s later. Its own probe then failed from 9 s
		  after the Stop, every 5 s, and the record read down at the third
		  failure. Polls came every 30 s.

		  From the Stop on, the replay follows a run that recovered: the path
		  stays dead through the reconnect and answers again 15 s after the
		  ModemManager restart.
		*/
		const POLL_MS = 30_000;
		const ROUND_MS = 5_000;

		function replay(stopAt: number, until: number): string[] {
			const firstFailure = stopAt + 9_000;
			let memory: DeadBearerMemory = { reconnects: 0 };
			let running: DataPathCheck | undefined = { ...check(), streamCycle: 1 };
			let lastDial: number | undefined;
			let restartedAt: number | undefined;
			const out: string[] = [];
			const health = (now: number): UplinkHealthRecord => {
				if (restartedAt !== undefined && now >= restartedAt + 15_000)
					return record({
						state: "up",
						probes: {
							successes:
								1 + Math.floor((now - restartedAt - 15_000) / ROUND_MS),
							failures: 0,
						},
					});
				if (now < firstFailure)
					return record({
						state: "up",
						probes: {
							successes: Math.min(39, 1 + Math.floor(now / ROUND_MS)),
							failures: 0,
						},
					});
				const failures = 1 + Math.floor((now - firstFailure) / ROUND_MS);
				return record({
					state: failures >= 3 ? "down" : "up",
					probes: { successes: 0, failures },
				});
			};
			for (let now = 0; now <= until; now += POLL_MS) {
				if (running === undefined) break;
				const streaming = now < stopAt;
				running = checkAfterStreamSample(running, {
					now,
					streaming,
					streamCycle: 1,
				});
				expect(checkExpired(running, now)).toBe(false);
				const sampled = health(now);
				const downAt = firstFailure + 2 * ROUND_MS;
				const decision = decideDeadBearer(
					input(
						now,
						{
							owned: false,
							keptUp: true,
							streamCycle: 1,
							stream: streaming ? "not_carrying" : "idle",
							record: sampled,
							...(sampled.state === "down" ? { downFor: now - downAt } : {}),
							lastDial,
							check: running,
						},
						memory,
					),
				);
				memory = decision.memory;
				if (decision.action === "reconnect") {
					running = {
						...running,
						reconnectedAt: now,
						stepFailures: sampled.probes.failures,
					};
					lastDial = now;
					out.push(`reconnect ${now}`);
				} else if (decision.action === "restart_modem_manager") {
					running = {
						...running,
						modemManagerRestartedAt: now,
						stepFailures: sampled.probes.failures,
					};
					lastDial = now;
					restartedAt = now;
					out.push(`restart ModemManager ${now}`);
				}
				if (decision.verdict !== undefined) {
					out.push(`${decision.verdict} ${now}`);
					running = undefined;
				}
			}
			return out;
		}

		test("the check is still open when the stream stops, and takes its steps after it", () => {
			// Nothing for the 187 s of the stream: no verdict at 60 s, no step.
			expect(replay(187_000, 180_000)).toEqual([]);
			// The record is down 19 s after the Stop; the reconnect follows one
			// settle later, the ModemManager restart one settle after that.
			expect(replay(187_000, 900_000)).toEqual([
				"reconnect 270000",
				"restart ModemManager 330000",
				"passed 390000",
			]);
		});

		test("a poll between the Stop and the first failed probe does not pass the check", () => {
			// Stopped 3 s before the poll at 210 s: the record still reads up
			// with the 39 successes counted under the stream.
			expect(replay(207_000, 210_000)).toEqual([]);
			expect(replay(207_000, 900_000)).toEqual([
				"reconnect 300000",
				"restart ModemManager 360000",
				"passed 420000",
			]);
		});
	});

	describe("a registered modem whose profile stayed inactive", () => {
		const inactive: Partial<DeadBearerInput> = {
			record: undefined,
			nmState: "30",
			mmState: "registered",
			keptUp: true,
			downOnRequest: false,
		};

		test("is brought up, then gets the ModemManager restart", () => {
			// No probe proves an inactive profile, so each hold counts from the
			// poll that saw it (again): 0 s, then 60 s and 120 s after the steps.
			expect(steps(900_000, inactive, check("module-restart"))).toEqual([
				"reconnect 50000",
				"restart ModemManager 110000",
				"failed 170000",
			]);
		});

		test("is not held against the time before it was seen inactive", () => {
			// Health has read the interface gone for ten minutes; the modem only
			// just registered again.
			expect(
				decideDeadBearer(
					input(30_000, {
						...inactive,
						owned: false,
						downFor: 600_000,
						check: check("module-restart"),
					}),
				),
			).toMatchObject({ action: "wait" });
		});

		test("stays down when it was taken down on request", () => {
			// Autoconnect is on, and NetworkManager says someone disconnected it.
			expect(
				steps(
					900_000,
					{ ...inactive, downOnRequest: true },
					check("module-restart"),
				),
			).toEqual([]);
		});

		test("stays down while the reason it is down is unread", () => {
			const { downOnRequest: _unread, ...unread } = inactive;
			expect(steps(900_000, unread, check("module-restart"))).toEqual([]);
		});

		test("stays down when nothing keeps its profile up", () => {
			expect(
				steps(900_000, { ...inactive, keptUp: false }, check("module-restart")),
			).toEqual([]);
		});

		test("is no outage without a check", () => {
			expect(
				decideDeadBearer(input(600_000, { ...inactive, owned: true })),
			).toMatchObject({ action: "none", reason: "no failed-probe outage" });
		});

		test("is left alone while it is not registered", () => {
			expect(
				steps(
					900_000,
					{ ...inactive, mmState: "searching" },
					check("module-restart"),
				),
			).toEqual([]);
		});
	});

	describe("a gap in coverage", () => {
		/**
		 * What the check does next, and when, on a path that health has read down
		 * since 15 s, looked at every 15 s from 30 s on.
		 */
		function next(
			running: DataPathCheck,
			at: (now: number) => Partial<DeadBearerInput>,
		): string | undefined {
			let memory: DeadBearerMemory = { reconnects: 0 };
			for (let now = 30_000; now <= 600_000; now += 15_000) {
				const decision = decideDeadBearer(
					input(
						now,
						{ owned: false, check: running, downFor: now - 15_000, ...at(now) },
						memory,
					),
				);
				memory = decision.memory;
				const step = decision.verdict ?? decision.action;
				if (step !== "none" && step !== "wait") return `${step} ${now}`;
			}
			return undefined;
		}

		const reconnected = { ...check(), reconnectedAt: 15_000 };

		for (const [running, step] of [
			[check(), "reconnect"],
			[reconnected, "restart_modem_manager"],
			[{ ...reconnected, modemManagerRestartedAt: 15_000 }, "failed"],
		] as const) {
			test(`${step} waits a whole hold from the first look with a network`, () => {
				expect(
					next(running, (now) => ({
						registration: now < 90_000 ? "searching" : "home",
					})),
				).toBe(`${step} ${90_000 + DATA_CHECK_SETTLE_MS}`);
			});

			test(`${step} comes when it did where there was no gap`, () => {
				expect(next(running, () => ({ registration: "home" }))).toBe(
					`${step} ${15_000 + DATA_CHECK_SETTLE_MS}`,
				);
			});
		}

		test.each([
			["up", 2],
			["down", DEAD_BEARER_MIN_FAILURES - 1],
		] as const)(
			"counts when it was seen only while health read %s after %d failed rounds",
			(state, failures) => {
				const few = record({ state, probes: { successes: 0, failures } });
				expect(
					next(reconnected, (now) =>
						now < 60_000
							? { registration: "searching", record: few }
							: { registration: "home" },
					),
				).toBe(`restart_modem_manager ${60_000 + DATA_CHECK_SETTLE_MS}`);
			},
		);

		test.each<[string, Partial<DeadBearerInput>]>([
			["NetworkManager cannot be read", { nmState: undefined }],
			[
				"a new interface has not answered a probe yet",
				{
					record: record({
						state: "up",
						probes: { successes: 0, failures: 1 },
					}),
				},
			],
		])("is not over at a look at which %s", (_name, between) => {
			expect(
				next(reconnected, (now) =>
					now < 90_000
						? { registration: "searching" }
						: now < 105_000
							? between
							: { registration: "home" },
				),
			).toBe(`restart_modem_manager ${105_000 + DATA_CHECK_SETTLE_MS}`);
		});

		test("puts nothing off once data has flowed after it", () => {
			expect(
				next(reconnected, (now) =>
					now < 45_000
						? { registration: "searching" }
						: now < 60_000
							? { record: record({ state: "up" }) }
							: { registration: "home" },
				),
			).toBe("restart_modem_manager 60000");
		});
	});
});

describe("a session that reads up while its interface holds no address", () => {
	// Health calls that a definitive loss and counts no failed probe for it.
	const noAddress = (wall = WALL) =>
		record(
			{
				state: "down",
				reason: "definitive_loss",
				probes: { successes: 0, failures: 0 },
			},
			wall,
		);
	const running: DataPathCheck = { cause: "network-type", since: 0 };

	test("gets the check's steps once it was seen for the whole hold", () => {
		const first = decideDeadBearer(
			input(30_000, {
				owned: false,
				record: noAddress(),
				downFor: 600_000,
				check: running,
			}),
		);
		expect(first).toMatchObject({ action: "wait" });
		const later = (now: number) =>
			decideDeadBearer(
				input(
					now,
					{ owned: false, record: noAddress(), check: running },
					first.memory,
				),
			).action;
		expect(later(30_000 + DATA_CHECK_SETTLE_MS - 1)).toBe("wait");
		expect(later(30_000 + DATA_CHECK_SETTLE_MS)).toBe("reconnect");
	});

	test("is no outage without a check, or while the session reads down", () => {
		expect(
			decideDeadBearer(input(600_000, { record: noAddress() })),
		).toMatchObject({ action: "none", reason: "no failed-probe outage" });
		expect(
			decideDeadBearer(
				input(600_000, {
					owned: false,
					record: noAddress(),
					nmState: "30",
					check: running,
				}),
			).action,
		).toBe("none");
	});

	test("has lost its data path", () => {
		expect(dataPathLost(input(0, { record: noAddress() }))).toBe(true);
		expect(dataPathLost(input(0, { record: noAddress(), nmState: "30" }))).toBe(
			false,
		);
	});
});

describe("dataPathStillLost", () => {
	const still = (overrides: Partial<DeadBearerInput> = {}, now = 10_000) =>
		dataPathStillLost(input(now, { record: undefined, ...overrides }), 0);
	const running: DataPathCheck = { cause: "network-type", since: 0 };

	test("a record that went missing with the reconnect is no sign of data", () => {
		expect(still()).toBe(true);
		// ModemManager went on listing the dead session as connected while
		// NetworkManager took the profile down and up.
		expect(still({ nmState: "30" })).toBe(true);
		expect(still({ recordFresh: false, record: record({ state: "up" }) })).toBe(
			true,
		);
	});

	test("without a check, a session that reads down ends it once health can judge the path again", () => {
		expect(still({ nmState: "30" }, DATA_CHECK_SETTLE_MS - 1)).toBe(true);
		expect(still({ nmState: "30" }, DATA_CHECK_SETTLE_MS)).toBe(false);
	});

	test("it stands while the session still reads up or cannot be read", () => {
		// The check ended with the path still dead: no probe has got through.
		expect(still({}, 3_600_000)).toBe(true);
		expect(still({ nmState: undefined }, 3_600_000)).toBe(true);
	});

	test("an `up` record no probe has earned does not take it back", () => {
		const untested = record({
			state: "up",
			probes: { successes: 0, failures: 2 },
		});
		expect(still({ record: untested })).toBe(true);
		expect(still({ record: untested, check: running })).toBe(true);
	});

	test("a ModemManager state that cannot be read, or is no longer registered, does not take it back", () => {
		for (const mmState of [undefined, "enabled"])
			expect(still({ check: running, mmState })).toBe(true);
	});

	test("under a check it stands until the check ends", () => {
		expect(still({ check: running }, 500_000)).toBe(true);
	});

	test.each([
		["the link reads up on fresh probes", { record: record({ state: "up" }) }],
		["its native path answers", { nativeAnswers: true }],
		["the stream carries traffic on it", { stream: "carrying" as const }],
	])("taken back when %s", (_name, overrides) => {
		expect(
			still({ check: running, ...(overrides as Partial<DeadBearerInput>) }),
		).toBe(false);
	});
});

describe("dataPathLost", () => {
	const lost = (overrides: Partial<DeadBearerInput> = {}) =>
		dataPathLost(input(0, overrides));
	const firstDown = record({
		state: "down",
		probes: { successes: 0, failures: 3 },
	});

	test("a bearer that reads connected while its probes fail has lost its data path", () => {
		expect(lost()).toBe(true);
		expect(lost({ mmState: "registered" })).toBe(true);
		// Whoever owns the profile: the row is wrong either way.
		expect(lost({ owned: false })).toBe(true);
		// From the first `down`, before a reconnect would be allowed.
		expect(lost({ record: firstDown })).toBe(true);
		// A stream that is up and reports this link idle agrees.
		expect(lost({ stream: "not_carrying" })).toBe(true);
	});

	test.each([
		["the link reads up", { record: record({ state: "up" }) }],
		["there is no record", { record: undefined }],
		["the record is past its lease", { recordFresh: false }],
		[
			"the link is down for another reason",
			{ record: record({ state: "down", reason: "no_carrier" as never }) },
		],
		["the bearer is not activated", { nmState: "30" }],
		["the bearer state is unread", { nmState: undefined }],
		["the modem is searching", { mmState: "searching" }],
		["the stream carries traffic on it", { stream: "carrying" as const }],
		["the stream's traffic on it is unknown", { stream: "unknown" as const }],
		["its native path answers", { nativeAnswers: true }],
	])("not when %s", (_name, overrides) => {
		expect(lost(overrides as Partial<DeadBearerInput>)).toBe(false);
	});
});

describe("runDeadBearerRecovery", () => {
	let now: number;
	let wall: number;
	let health: UplinkHealthRecord | undefined;
	let others: UplinkHealthRecord[];
	let clatParents: Record<string, string>;
	let tunHealth: UplinkHealthRecord | undefined;
	/** The modem's own record stops refreshing (its probes stopped reporting). */
	let healthFrozen: boolean;
	/** The translator's record stops refreshing too. */
	let tunFrozen: boolean;
	let streaming: boolean;
	/** The stream is being stopped; its live flag stays until it has. */
	let stopping: boolean;
	/** The window that tries to bring a lost stream back, if one opened. */
	let streamLost: boolean;
	let carrying: Record<string, LinkCarryingState>;
	let autoconnect: string;
	let grant: boolean;
	let nmState: string | undefined;
	let mmState: string | undefined;
	let connectResult: boolean;
	let dials: Map<string, number>;
	let calls: string[];
	let ownerReads: number;
	/** Runs while the poll waits for a modem's NetworkManager state. */
	let onOwnerRead: (() => void) | undefined;
	let onDisconnect: (() => Promise<void>) | undefined;
	/** The modem's NM device as NetworkManager would report it. */
	let device: NmDeviceState | undefined;
	/** What the device reads once the `down` was issued. */
	let afterDown: NmDeviceState | undefined;
	let sleeps: number;
	/** `nmcli device status` fails: the device lookup cannot answer. */
	let lookupFails: boolean;
	/** Data-path checks asked for since the last poll. */
	let requests: Map<string, DataPathCheckCause>;
	/** ModemManager's 3GPP registration, read while it says connected. */
	let registration: string | undefined;
	/** When the module was last restarted by this backend, if ever. */
	let moduleRestartAt: number | undefined;
	/** The rows published for a changed "No data" state, per broadcast. */
	let broadcasts: number[][];
	let onConnect: (() => void) | undefined;
	/** Failed probe rounds health has counted on the modem's link. */
	let deadFailures: number;
	/** The disruptive-action gate's answer while no stream runs. */
	let gate: DisruptiveActionDecision;
	let restartResult: ModemManagerRestartResult;
	let onRestart: (() => Promise<void>) | undefined;
	/** NetworkManager's reason code for the profile's device state. */
	let nmReason: string | undefined;
	/** The keyed tag of the modem on the port. */
	let identityTag: string | undefined;
	/** Which activation has the profile up on its interface, if one has. */
	let activation: number | undefined;
	/** The port each listed modem id sits on. */
	let stableKeys: Record<number, string>;
	/** Profiles noted as owed a dial. */
	let owed: string[];

	function modem(): Modem {
		return {
			ifname: "wwan0",
			name: "Test modem",
			sim_network: "Test",
			network_type: { supported: {}, active: null },
			config: {
				conn: UUID,
				autoconfig: false,
				apn: "internet",
				username: "",
				password: "",
				roaming: false,
				network: "",
			},
		};
	}

	function deps(): Partial<DeadBearerDeps> {
		return {
			now: () => now,
			wallNow: () => wall,
			ids: () => getModemIds(),
			stableKey: (id) => stableKeys[id],
			health: (iface) =>
				iface === "wwan0" ? health : iface === "clat7" ? tunHealth : undefined,
			healthList: () => [
				...(health ? [health] : []),
				...(tunHealth ? [tunHealth] : []),
				...others,
			],
			clatParent: (iface) => clatParents[iface],
			clatTun: (parent) =>
				Object.keys(clatParents).find((tun) => clatParents[tun] === parent),
			streaming: () => streaming,
			lifecycle: () =>
				!streaming ? "idle" : stopping ? "stopping" : "streaming",
			streamLost: () => streamLost,
			carrying: (iface) => carrying[iface] ?? "unknown",
			readAutoconnect: async () => {
				ownerReads++;
				return autoconnect;
			},
			automaticReady: async () => grant,
			nmState: async () => {
				ownerReads++;
				onOwnerRead?.();
				return nmState;
			},
			mmState: async () => mmState,
			registration: async () => registration,
			lastDial: (key) => dials.get(key),
			noteDial: (key) => {
				dials.set(key, now);
			},
			oweDial: (key, uuid) => {
				owed.push(`${key} ${uuid}`);
			},
			disconnect: async (uuid) => {
				calls.push(`down ${uuid}`);
				device = afterDown;
				await onDisconnect?.();
			},
			connect: async (uuid, timeout) => {
				calls.push(`up ${uuid} ${timeout}`);
				device = { state: "100", connection: uuid };
				activation = (activation ?? 0) + 1;
				onConnect?.();
				return connectResult;
			},
			takeCheckRequests: () => {
				const taken = requests;
				requests = new Map();
				return taken;
			},
			lastModuleRestart: () => moduleRestartAt,
			// The real gate refuses on a stream, on unknown stream state and on
			// update work.
			restartGate: async () =>
				streaming ? { allowed: false, reason: "streaming" } : gate,
			// As the real one: a restart the gate refuses never takes its last
			// look, and one whose last look says no sends nothing.
			restartModemManager: async (begin) => {
				if (restartResult === "refused") return "refused";
				if (!begin()) return "refused";
				calls.push("restart ModemManager");
				await onRestart?.();
				return restartResult;
			},
			nmStateReason: async () => nmReason,
			identity: () => identityTag,
			activation: async (uuid, iface) =>
				activation !== undefined && uuid === UUID && iface === "wwan0"
					? `/org/freedesktop/NetworkManager/ActiveConnection/${activation}`
					: undefined,
			broadcast: (ids) => {
				broadcasts.push([...ids]);
			},
			resolveDevice: async () => (lookupFails ? undefined : "cdc-wdm0"),
			deviceState: async () => device,
			sleep: async (ms) => {
				sleeps++;
				now += ms;
			},
		};
	}

	const eth = () =>
		record({ iface: "eth0", kind: "ethernet", state: "up" }, wall);
	const dead = () =>
		record(
			{ state: "down", probes: { successes: 0, failures: deadFailures } },
			wall,
		);
	const tunDead = () =>
		record({ iface: "clat7", kind: "other", state: "down" }, wall);
	const tunUp = () =>
		record({ iface: "clat7", kind: "other", state: "up" }, wall);

	/** Polls every 15 s until `until`, keeping health fresh. */
	async function pollUntil(until: number): Promise<number[]> {
		const reconnectedAt: number[] = [];
		while (now < until) {
			now += 15_000;
			wall += 15_000;
			// Three more failed rounds, at one every 5 s.
			if (health?.state === "down" && !healthFrozen) deadFailures += 3;
			if (health && !healthFrozen)
				health =
					health.state !== "down"
						? record({ state: "up" }, wall)
						: health.reason === "definitive_loss"
							? { ...health, staleAt: wall + 15_000 }
							: dead();
			if (tunHealth && !tunFrozen)
				tunHealth = tunHealth.state === "down" ? tunDead() : tunUp();
			others = others.map((other) => ({ ...other, staleAt: wall + 15_000 }));
			const before = calls.length;
			await runDeadBearerRecovery();
			if (calls.length > before) reconnectedAt.push(now);
		}
		return reconnectedAt;
	}

	beforeEach(() => {
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		setForwardActive(false);
		now = 0;
		wall = WALL;
		health = undefined;
		others = [];
		clatParents = {};
		tunHealth = undefined;
		healthFrozen = false;
		tunFrozen = false;
		streaming = false;
		stopping = false;
		streamLost = false;
		carrying = {};
		autoconnect = "no";
		grant = true;
		nmState = "100";
		mmState = "connected";
		registration = "home";
		connectResult = true;
		dials = new Map();
		calls = [];
		ownerReads = 0;
		onOwnerRead = undefined;
		onDisconnect = undefined;
		device = { state: "100", connection: UUID };
		afterDown = { state: "30", connection: undefined };
		sleeps = 0;
		lookupFails = false;
		requests = new Map();
		moduleRestartAt = undefined;
		broadcasts = [];
		onConnect = undefined;
		deadFailures = DEAD_BEARER_MIN_FAILURES;
		gate = { allowed: true };
		restartResult = "restarted";
		onRestart = undefined;
		nmReason = "0";
		identityTag = undefined;
		activation = 1;
		stableKeys = { 2: KEY };
		owed = [];
		resetLinkTeardownPendingForTest();
		for (const id of getModemIds()) removeModem(id);
		setModem(2, modem());
		setDeadBearerDepsForTest(deps());
	});

	afterEach(() => {
		setDeadBearerDepsForTest(null);
		resetLinkTeardownPendingForTest();
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		for (const id of getModemIds()) removeModem(id);
	});

	test("a dead bearer is taken down and brought up once the hold has passed", async () => {
		others = [eth()];
		health = dead();
		const at = await pollUntil(120_000);
		expect(at).toEqual([75_000]);
		expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
		expect(dials.get(KEY)).toBe(75_000);
	});

	test("a modem carrying the stream is left alone even when its probes fail", async () => {
		others = [eth()];
		health = dead();
		streaming = true;
		carrying = { wwan0: "carrying" };
		expect(await pollUntil(3_600_000)).toEqual([]);
	});

	test("while streaming, a link without traffic evidence is left alone", async () => {
		others = [eth()];
		health = dead();
		streaming = true;
		const warn = spyOn(logger, "warn");
		try {
			expect(await pollUntil(3_600_000)).toEqual([]);
			expect(
				warn.mock.calls.filter(([message]) =>
					message.startsWith("modem recovery held back"),
				),
			).toEqual([
				[
					"modem recovery held back: stream traffic veto",
					{
						id: 2,
						recovery: "data_session_reconnect",
						recoveryTraffic: "stream_traffic_unknown",
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	test("a stream that starts carrying while the poll reads the modem is the one the poll decides on", async () => {
		others = [eth()];
		health = dead();
		// The poll looks at the link before the owner reads and sees no stream.
		// The Start comes during those reads, and the link carries it.
		onOwnerRead = () => {
			streaming = true;
			carrying = { wwan0: "carrying" };
		};
		const warn = spyOn(logger, "warn");
		try {
			expect(await pollUntil(15_000)).toEqual([]);
			expect(getModem(2)?.data_path_lost).toBeUndefined();
			expect(broadcasts).toEqual([]);
			expect(
				warn.mock.calls.filter(([message]) =>
					message.startsWith("modem recovery held back"),
				),
			).toEqual([
				[
					"modem recovery held back: stream traffic veto",
					{
						id: 2,
						recovery: "data_session_reconnect",
						recoveryTraffic: "carrying_stream_traffic",
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	test("traffic seen before a Stop during the owner reads ends the old outage", async () => {
		others = [eth()];
		health = dead();
		expect(await pollUntil(60_000)).toEqual([]);
		expect(getModem(2)?.data_path_lost).toBe(true);

		streaming = true;
		carrying = { wwan0: "carrying" };
		onOwnerRead = () => {
			streaming = false;
			onOwnerRead = undefined;
		};
		expect(await pollUntil(75_000)).toEqual([]);
		expect(getModem(2)?.data_path_lost).toBe(false);
		// The next failed poll at 90 s starts a new 60 s hold.
		expect(await pollUntil(135_000)).toEqual([]);
		expect(await pollUntil(150_000)).toEqual([150_000]);
	});

	test("a stream seen after the owner reads restarts the hold at that sample", async () => {
		others = [eth()];
		health = dead();
		expect(await pollUntil(60_000)).toEqual([]);
		onOwnerRead = () => {
			now += 3_000;
			wall += 3_000;
			streamComesAndGoes();
			onOwnerRead = undefined;
		};
		expect(await pollUntil(75_000)).toEqual([]);
		expect(now).toBe(78_000);
		// Poll at exactly one hold after each of the two samples.
		now = 120_000;
		wall = WALL + now;
		expect(await pollUntil(135_000)).toEqual([]);
		now += 3_000;
		wall += 3_000;
		await runDeadBearerRecovery();
		expect(dials.get(KEY)).toBe(138_000);
	});

	test.each(["after", "during"] as const)(
		"a stale traffic veto cannot survive detach when the index is reused %s the read",
		async (reuse) => {
			health = dead();
			streaming = true;
			const started = Promise.withResolvers<void>();
			const read = Promise.withResolvers<string>();
			setDeadBearerDepsForTest({
				...deps(),
				readAutoconnect: () => {
					started.resolve();
					return read.promise;
				},
			});
			const warn = spyOn(logger, "warn");
			const vetoes = () =>
				warn.mock.calls.filter(
					([msg]) => msg === "modem recovery held back: stream traffic veto",
				);
			try {
				const poll = runDeadBearerRecovery();
				await started.promise;
				removeModem(2);
				if (reuse === "during") setModem(2, modem());
				read.resolve(autoconnect);
				await poll;
				if (reuse === "after") setModem(2, modem());
				const afterStalePoll = vetoes().length;
				await runDeadBearerRecovery();
				await runDeadBearerRecovery();
				expect([afterStalePoll, vetoes().length]).toEqual([0, 1]);
			} finally {
				warn.mockRestore();
			}
		},
	);

	test.each(["retained", "missing"] as const)(
		"a missing profile clears the stream traffic veto with identity %s",
		async (identity) => {
			health = dead();
			streaming = true;
			const warn = spyOn(logger, "warn");
			const info = spyOn(logger, "info");
			try {
				await runDeadBearerRecovery();
				const { config: _config, ...withoutProfile } = modem();
				setModem(2, withoutProfile);
				if (identity === "missing") delete stableKeys[2];
				await runDeadBearerRecovery();
				await runDeadBearerRecovery();
				stableKeys[2] = KEY;
				setModem(2, modem());
				await runDeadBearerRecovery();
				await runDeadBearerRecovery();
				expect(
					info.mock.calls.filter(
						([msg]) => msg === "modem recovery no longer held back",
					),
				).toEqual([
					[
						"modem recovery no longer held back",
						{ id: 2, recovery: "data_session_reconnect" },
					],
				]);
				expect(
					warn.mock.calls.filter(
						([msg]) => msg === "modem recovery held back: stream traffic veto",
					),
				).toHaveLength(2);
			} finally {
				warn.mockRestore();
				info.mockRestore();
			}
		},
	);

	test("while streaming, a link the sender reports as carrying nothing is reconnected", async () => {
		others = [eth()];
		health = dead();
		streaming = true;
		carrying = { wwan0: "not_carrying" };
		expect(await pollUntil(120_000)).toEqual([75_000]);
	});

	/*
	  The reconnect runs under a journal-only key, which never refuses a Stream
	  Start, and its owner reads await. These pin that a stream admitted, gone
	  live or ended during those reads stops the teardown, and that no stream is
	  admitted while the link goes down.
	*/
	/** Runs `during` in the first `times` owner reads made under the lease. */
	function duringLeasedReads(during: () => void, times = 1): void {
		let left = times;
		const base = deps();
		setDeadBearerDepsForTest({
			...base,
			mmState: async (id) => {
				if (left > 0 && isModemMutationHeld(KEY)) {
					left--;
					during();
				}
				return (await base.mmState?.(id)) ?? mmState;
			},
		});
	}

	describe("a modem that lost its network while ModemManager keeps it connected", () => {
		beforeEach(() => {
			others = [eth()];
			health = dead();
			registration = "searching";
		});

		test.each([false, true])(
			"keeps its session until the network is back (stream running: %s)",
			async (live) => {
				streaming = live;
				carrying = { wwan0: "not_carrying" };
				expect(await pollUntil(600_000)).toEqual([]);
				expect(calls).toEqual([]);
				// The row still says that no data gets through.
				expect(getModem(2)?.data_path_lost).toBe(true);
			},
		);

		test("is reconnected when its session is still dead a hold after the network is back", async () => {
			await pollUntil(300_000);
			registration = "home";
			// Seen with a network at 315 s.
			expect(await pollUntil(390_000)).toEqual([375_000]);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
		});

		test("is not taken down when the network goes right before the teardown", async () => {
			registration = "home";
			duringLeasedReads(() => {
				registration = "searching";
			});
			expect(await pollUntil(600_000)).toEqual([]);
			expect(calls).toEqual([]);
		});

		test("is reconnected as before when its registration cannot be read", async () => {
			registration = undefined;
			expect(await pollUntil(120_000)).toEqual([75_000]);
		});
	});

	describe("a stream never starts into a teardown", () => {
		test("a Start admitted during the owner reads is not taken down", async () => {
			others = [eth()];
			health = dead();
			let admission: LifecycleLease | undefined;
			duringLeasedReads(() => {
				const admitted = tryAcquireLifecycle("streaming");
				// The background lease stays journal-only: the Start is admitted.
				expect(admitted.admitted).toBe(true);
				if (admitted.admitted) admission = admitted.lease;
			});
			expect(await pollUntil(75_000)).toEqual([]);
			expect(admission).toBeDefined();
			// The launch failed and released. The skip restarted the outage hold
			// (seen again at 90 s) and charged no spacing.
			admission?.release();
			expect(await pollUntil(150_000)).toEqual([150_000]);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
		});

		test("a stream that went live during the owner reads is not taken down", async () => {
			others = [eth()];
			health = dead();
			duringLeasedReads(() => {
				streaming = true;
			});
			expect(await pollUntil(600_000)).toEqual([]);
			expect(calls).toEqual([]);
		});

		test("a stream that ends during the owner reads skips this poll and restarts the hold", async () => {
			others = [eth()];
			health = dead();
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			duringLeasedReads(() => {
				streaming = false;
			});
			expect(await pollUntil(75_000)).toEqual([]);
			expect(dials.get(KEY)).toBeUndefined();
			expect(await pollUntil(135_000)).toEqual([]);
			expect(await pollUntil(150_000)).toEqual([150_000]);
		});

		test("no stream or restoration is admitted while the link goes down; one is once it is down", async () => {
			others = [eth()];
			health = dead();
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			const events: string[] = [];
			onDisconnect = async () => {
				// Engine loss: retirement clears the flag, restoration tries to start.
				streaming = false;
				const during = tryAcquireLifecycle("streaming");
				events.push(`admitted during down: ${during.admitted}`);
				events.push(`holder: ${currentLifecycleHolder()}`);
				events.push(`start waits: ${linkTeardownSettled() !== undefined}`);
			};
			const base = deps();
			setDeadBearerDepsForTest({
				...base,
				connect: async (uuid, timeout) => {
					const before = tryAcquireLifecycle("streaming");
					events.push(`admitted before up: ${before.admitted}`);
					if (before.admitted) before.lease.release();
					return (await base.connect?.(uuid, timeout)) ?? true;
				},
			});
			expect(await pollUntil(75_000)).toEqual([75_000]);
			expect(events).toEqual([
				"admitted during down: false",
				"holder: modem-transition",
				"start waits: true",
				"admitted before up: true",
			]);
		});

		test("a down that throws still releases the interlock", async () => {
			others = [eth()];
			health = dead();
			onDisconnect = async () => {
				throw new Error("nmcli failed");
			};
			await pollUntil(75_000);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(linkTeardownSettled()).toBeUndefined();
		});

		test("a link teardown is skipped while another transition holds the interlock", async () => {
			others = [eth()];
			health = dead();
			let transition: LifecycleLease | undefined;
			duringLeasedReads(() => {
				const held = tryAcquireLifecycle("modem-transition");
				if (held.admitted) transition = held.lease;
			});
			expect(await pollUntil(75_000)).toEqual([]);
			transition?.release();
			// Another modem's change is not stream activity: no hold restart, so
			// the next poll reconnects.
			expect(await pollUntil(90_000)).toEqual([90_000]);
		});

		test("another modem restarting does not restart this outage's reconnect hold", async () => {
			others = [eth()];
			health = dead();
			const restart = tryAcquireModemRestartKey("other-modem");
			expect(restart).toBeDefined();
			try {
				expect(await pollUntil(75_000)).toEqual([]);
			} finally {
				restart?.release();
			}
			expect(await pollUntil(90_000)).toEqual([90_000]);
		});

		test("a bookkeeping failure after the hold still releases it", async () => {
			others = [eth()];
			health = dead();
			setDeadBearerDepsForTest({
				...deps(),
				noteDial: () => {
					throw new Error("dial clock unavailable");
				},
			});
			await pollUntil(75_000);
			expect(calls).toEqual([]);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(linkTeardownSettled()).toBeUndefined();
		});

		test("a stream started and ended during the owner reads still skips", async () => {
			others = [eth()];
			health = dead();
			duringLeasedReads(streamComesAndGoes);
			expect(await pollUntil(75_000)).toEqual([]);
			expect(calls).toEqual([]);
		});
	});

	/*
	  The hold ends only when NetworkManager shows the device has let go of the
	  connection, at most LINK_TEARDOWN_MAX_HOLD_MS. A link whose deactivation has
	  not settled stays out of the bond until a later poll reads it settled, and
	  the profile is brought back only onto a free device.
	*/
	describe("the teardown settles before a stream may use the link set", () => {
		test("the interlock is held until the device reads disconnected", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "110", connection: UUID };
			const seen: string[] = [];
			setDeadBearerDepsForTest({
				...deps(),
				sleep: async (ms) => {
					seen.push(
						`${currentLifecycleHolder()} pending ${isLinkTeardownPending("wwan0")}`,
					);
					now += ms;
					if (sleeps++ === 2) device = { state: "30", connection: undefined };
				},
			});
			expect(await pollUntil(75_000)).toHaveLength(1);
			expect(seen).toEqual([
				"modem-transition pending true",
				"modem-transition pending true",
				"modem-transition pending true",
			]);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(isLinkTeardownPending("wwan0")).toBe(false);
		});

		test("a down that never settles releases at the bound and keeps the link out of the bond until a poll reads it settled", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "110", connection: UUID };
			const start = 75_000;
			expect(await pollUntil(75_000)).toHaveLength(1);
			expect(now - start).toBeGreaterThanOrEqual(LINK_TEARDOWN_MAX_HOLD_MS);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(linkTeardownSettled()).toBeUndefined();
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			// No `up` onto a device still deactivating.
			expect(calls).toEqual([`down ${UUID}`]);
			// Still deactivating at the next poll: still excluded.
			await pollUntil(now + 15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			device = { state: "30", connection: undefined };
			await pollUntil(now + 15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
		});

		test("an nmcli down that times out (exit 3) with deactivation pending: restoration waits out the hold, then bonds without the link, and no up follows", async () => {
			others = [eth()];
			health = dead();
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			// nmcli gives up and nmDisconnect answers false; NM is still deactivating.
			afterDown = { state: "110", connection: UUID };
			const events: string[] = [];
			setDeadBearerDepsForTest({
				...deps(),
				disconnect: async (uuid) => {
					calls.push(`down ${uuid}`);
					device = afterDown;
					// Engine loss: retirement clears the flag, restoration tries to start.
					streaming = false;
					const during = tryAcquireLifecycle("streaming");
					events.push(
						`restoration admitted during the hold: ${during.admitted}`,
					);
					return false;
				},
			});
			await pollUntil(75_000);
			const after = tryAcquireLifecycle("streaming");
			events.push(`restoration admitted after the bound: ${after.admitted}`);
			if (after.admitted) after.lease.release();
			expect(events).toEqual([
				"restoration admitted during the hold: false",
				"restoration admitted after the bound: true",
			]);
			// The bond leaves the still-deactivating link out, and nothing dials it.
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			expect(calls).toEqual([`down ${UUID}`]);
		});

		test("a down whose nmcli child hangs still releases the hold at the bound", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "110", connection: UUID };
			setDeadBearerDepsForTest({
				...deps(),
				disconnect: (uuid) => {
					calls.push(`down ${uuid}`);
					device = afterDown;
					return new Promise(() => {});
				},
			});
			await pollUntil(75_000);
			expect(now - 75_000).toBeGreaterThanOrEqual(LINK_TEARDOWN_MAX_HOLD_MS);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(linkTeardownSettled()).toBeUndefined();
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			expect(calls).toEqual([`down ${UUID}`]);
		});

		test("an overlapping status poll during the down neither lifts the mark nor lets it lapse (exit 3, then deactivating)", async () => {
			others = [eth()];
			health = dead();
			// nmcli gives up at once while NM still reads the connection activated.
			afterDown = { state: "100", connection: UUID };
			let overlapped = false;
			setDeadBearerDepsForTest({
				...deps(),
				sleep: async (ms) => {
					now += ms;
					if (!overlapped) {
						overlapped = true;
						// The next 30 s poll is not awaited by the previous one.
						await runDeadBearerRecovery();
						expect(isLinkTeardownPending("wwan0")).toBe(true);
						device = { state: "110", connection: UUID };
					}
				},
			});
			await pollUntil(75_000);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(device?.state).toBe("110");
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			expect(calls).toEqual([`down ${UUID}`]);
		});

		test("an unsettled teardown re-marks its link even if the mark was lifted meanwhile", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "110", connection: UUID };
			let lifted = false;
			setDeadBearerDepsForTest({
				...deps(),
				sleep: async (ms) => {
					now += ms;
					if (!lifted) {
						lifted = true;
						setLinkTeardownPending(["wwan0"], false);
					}
				},
			});
			await pollUntil(75_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
		});

		test("a mark no profiled modem owns is lifted", async () => {
			setLinkTeardownPending(["wwan0", "wwan5"], true);
			// wwan0 re-enumerated without a profile; wwan5 belongs to no modem.
			setModem(2, { ...modem(), config: undefined });
			await pollUntil(15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
			expect(isLinkTeardownPending("wwan5")).toBe(false);
		});

		test("a mark whose profile no device carries any more is lifted", async () => {
			setLinkTeardownPending(["wwan0"], true);
			setDeadBearerDepsForTest({ ...deps(), resolveDevice: async () => null });
			await pollUntil(15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
		});

		test("a poll whose device lookup fails keeps the mark, and a link still deactivating is re-marked on every poll", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "110", connection: UUID };
			await pollUntil(75_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			// `nmcli device status` fails for one poll.
			lookupFails = true;
			await pollUntil(now + 15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			// Lifted by anything else meanwhile: the next poll that reads 110
			// marks it again.
			lookupFails = false;
			setLinkTeardownPending(["wwan0"], false);
			await pollUntil(now + 15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			device = { state: "30", connection: undefined };
			await pollUntil(now + 15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
		});

		test("a device that frees up just after the bound still gets no up", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "110", connection: UUID };
			let lastBoundRead = false;
			setDeadBearerDepsForTest({
				...deps(),
				deviceState: async () => {
					if (now - 75_000 < LINK_TEARDOWN_MAX_HOLD_MS) return device;
					if (!lastBoundRead) {
						lastBoundRead = true;
						return device;
					}
					return { state: "30", connection: undefined };
				},
			});
			await pollUntil(75_000);
			expect(calls).toEqual([`down ${UUID}`]);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
		});

		test("an unreadable device keeps the link excluded", async () => {
			others = [eth()];
			health = dead();
			afterDown = undefined;
			await pollUntil(75_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			await pollUntil(now + 15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
		});

		test("after a restart, a link NetworkManager still shows deactivating is excluded until it settles", async () => {
			device = { state: "110", connection: UUID };
			await seedPendingTeardowns();
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			await pollUntil(15_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			device = { state: "30", connection: undefined };
			await pollUntil(30_000);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
		});

		test("the startup scan leaves a settled link alone", async () => {
			await seedPendingTeardowns();
			expect(isLinkTeardownPending("wwan0")).toBe(false);
		});

		test("no up when another profile took the device after the down", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "100", connection: "other-profile" };
			expect(await pollUntil(75_000)).toHaveLength(1);
			expect(calls).toEqual([`down ${UUID}`]);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
		});

		test("no up when the device is not yet free", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "20", connection: undefined };
			expect(await pollUntil(75_000)).toHaveLength(1);
			expect(calls).toEqual([`down ${UUID}`]);
		});

		test("a down that left the connection up is not followed by an up", async () => {
			others = [eth()];
			health = dead();
			afterDown = { state: "100", connection: UUID };
			expect(await pollUntil(75_000)).toHaveLength(1);
			expect(calls).toEqual([`down ${UUID}`]);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
			expect(currentLifecycleHolder()).toBeUndefined();
		});
	});

	/** A stream that went live and is over again. */
	function streamComesAndGoes(): void {
		const admitted = tryAcquireLifecycle("streaming");
		expect(admitted.admitted).toBe(true);
		if (!admitted.admitted) return;
		countStartedStream();
		admitted.lease.release();
	}

	/** A Start that was admitted and failed: nothing went out on any link. */
	function startFails(): void {
		const admitted = tryAcquireLifecycle("streaming");
		expect(admitted.admitted).toBe(true);
		if (admitted.admitted) admitted.lease.release();
	}

	describe("stream activity restarts the outage hold, a bounded number of times", () => {
		test("a stream that came and went between two polls restarts the hold", async () => {
			others = [eth()];
			health = dead();
			expect(await pollUntil(60_000)).toEqual([]);
			streamComesAndGoes();
			// Seen again at 75 s, so the 60 s hold ends at 135 s.
			expect(await pollUntil(150_000)).toEqual([135_000]);
		});

		test("the restart count starts again with each outage", async () => {
			others = [eth()];
			health = dead();
			duringLeasedReads(streamComesAndGoes, DEAD_BEARER_MAX_HOLD_RESTARTS + 1);
			// Three flaps (75, 150, 225 s) use up this outage's restarts.
			expect(await pollUntil(240_000)).toEqual([]);
			// The bearer drops for a poll: no outage, the count resets.
			nmState = "20";
			expect(await pollUntil(255_000)).toEqual([]);
			nmState = "100";
			// New outage from 270 s; the fourth flap at 330 s restarts it again,
			// so the reconnect waits for the hold from 345 s.
			expect(await pollUntil(420_000)).toEqual([405_000]);
		});

		test("a stream flapping at every eligible poll defers recovery at most the cap", async () => {
			others = [eth()];
			health = dead();
			duringLeasedReads(streamComesAndGoes, DEAD_BEARER_MAX_HOLD_RESTARTS + 1);
			// Skips at 75, 150 and 225 s restart the hold; the skip at 300 s does
			// not, so the next quiet poll reconnects.
			expect(await pollUntil(330_000)).toEqual([315_000]);
		});

		test("a stream that goes live with unknown traffic during the owner reads counts against the cap", async () => {
			others = [eth()];
			health = dead();
			duringLeasedReads(() => {
				const admitted = tryAcquireLifecycle("streaming");
				if (admitted.admitted) {
					// Live, and the sender has no verdict on this link yet.
					countStartedStream();
					streaming = true;
					admitted.lease.release();
				}
			}, DEAD_BEARER_MAX_HOLD_RESTARTS + 1);
			const at: number[] = [];
			while (now < 330_000) {
				at.push(...(await pollUntil(now + 15_000)));
				// The stream stopped again before the next poll.
				streaming = false;
			}
			// The same cap as a stream that came and went: no `down` while it
			// was live, and the outage's age is kept, not cleared.
			expect(at).toEqual([315_000]);
		});

		test("unknown traffic first seen at the ordinary decision cannot bypass the cap", async () => {
			others = [eth()];
			health = dead();
			const starts = new Set([75_000, 150_000, 225_000, 300_000]);
			onOwnerRead = () => {
				if (!starts.delete(now)) return;
				streamComesAndGoes();
				streaming = true;
			};
			const at: number[] = [];
			while (now < 315_000) {
				at.push(...(await pollUntil(now + 15_000)));
				streaming = false;
			}
			expect(starts.size).toBe(0);
			expect(at).toEqual([315_000]);
		});

		test("an outage that ends while a Start holds the interlock is forgotten, also past the cap", async () => {
			others = [eth()];
			health = dead();
			let flaps = 0;
			let held: LifecycleLease | undefined;
			duringLeasedReads(() => {
				const admitted = tryAcquireLifecycle("streaming");
				if (!admitted.admitted) return;
				if (++flaps <= DEAD_BEARER_MAX_HOLD_RESTARTS) {
					countStartedStream();
					admitted.lease.release();
					return;
				}
				// Past the cap: the Start still holds the interlock while the
				// link answers again.
				held = admitted.lease;
				health = record({ state: "up" }, wall);
			}, DEAD_BEARER_MAX_HOLD_RESTARTS + 1);
			expect(await pollUntil(300_000)).toEqual([]);
			expect(held).toBeDefined();
			held?.release();
			health = dead();
			// A new outage from 315 s waits its own 60 s hold.
			expect(await pollUntil(390_000)).toEqual([375_000]);
		});

		test("a stream that goes live while the other uplink drops does not end the outage past the cap", async () => {
			others = [eth()];
			health = dead();
			let flaps = 0;
			let held: LifecycleLease | undefined;
			duringLeasedReads(() => {
				const admitted = tryAcquireLifecycle("streaming");
				if (!admitted.admitted) return;
				if (++flaps <= DEAD_BEARER_MAX_HOLD_RESTARTS) {
					countStartedStream();
					admitted.lease.release();
					return;
				}
				// Past the cap: live with unknown traffic, still holding the
				// interlock, and the other uplink is gone (the five-minute hold).
				held = admitted.lease;
				countStartedStream();
				streaming = true;
				others = [];
			}, DEAD_BEARER_MAX_HOLD_RESTARTS + 1);
			expect(await pollUntil(300_000)).toEqual([]);
			expect(held).toBeDefined();
			held?.release();
			streaming = false;
			others = [eth()];
			// The outage from 240 s is still the same outage, and the cap is used up.
			expect(await pollUntil(330_000)).toEqual([315_000]);
		});

		test("traffic carried on the link during the owner reads ends the outage, also past the cap", async () => {
			others = [eth()];
			health = dead();
			let flaps = 0;
			duringLeasedReads(() => {
				streamComesAndGoes();
				if (++flaps > DEAD_BEARER_MAX_HOLD_RESTARTS) {
					// Past the cap: live, and the sender sees data go out on this link.
					streaming = true;
					carrying = { wwan0: "carrying" };
				}
			}, DEAD_BEARER_MAX_HOLD_RESTARTS + 1);
			expect(await pollUntil(300_000)).toEqual([]);
			streaming = false;
			carrying = {};
			// The link carried traffic at 300 s: a new outage from 315 s.
			expect(await pollUntil(390_000)).toEqual([375_000]);
		});

		/** `before` runs as each lease begins, `during` in its owner reads; `n` counts leases from 1. */
		function aroundLeases(
			before: (n: number) => void,
			during: (n: number) => void,
		): void {
			let leases = 0;
			const base = deps();
			setDeadBearerDepsForTest({
				...base,
				mutate: (key, run) => {
					before(++leases);
					return withBackgroundModemLease(key, run);
				},
				mmState: async (id) => {
					if (isModemMutationHeld(KEY)) during(leases);
					return (await base.mmState?.(id)) ?? mmState;
				},
			});
		}

		test("traffic the lease saw first ends the outage even if the stream stops during the reads", async () => {
			others = [eth()];
			health = dead();
			const last = DEAD_BEARER_MAX_HOLD_RESTARTS + 1;
			aroundLeases(
				(n) => {
					if (n === last) {
						streaming = true;
						carrying = { wwan0: "carrying" };
					}
				},
				(n) => {
					if (n < last) {
						streamComesAndGoes();
					} else if (n === last) {
						streaming = false;
						carrying = {};
					}
				},
			);
			expect(await pollUntil(300_000)).toEqual([]);
			expect(await pollUntil(390_000)).toEqual([375_000]);
		});

		test("Starts that fail do not hold back the reconnect of the only link", async () => {
			health = dead();
			while (now < 300_000) {
				startFails();
				expect(await pollUntil(now + 15_000)).toEqual([]);
			}
			// First seen without data at 15 s: the five-minute hold ends at 315 s.
			expect(await pollUntil(330_000)).toEqual([315_000]);
		});

		test("Starts that fail do not hold back a reconnect beside another link", async () => {
			others = [eth()];
			health = dead();
			while (now < 60_000) {
				startFails();
				expect(await pollUntil(now + 15_000)).toEqual([]);
			}
			expect(await pollUntil(90_000)).toEqual([75_000]);
		});

		test("a Start that fails during the owner reads does not stop the reconnect", async () => {
			others = [eth()];
			health = dead();
			duringLeasedReads(startFails);
			expect(await pollUntil(90_000)).toEqual([75_000]);
		});
	});

	test("a native answer the lease saw first ends the outage even if it is gone after the reads", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = dead();
		let leases = 0;
		const base = deps();
		setDeadBearerDepsForTest({
			...base,
			mutate: (key, run) => {
				if (++leases === 1) health = record({ state: "up" }, wall);
				return withBackgroundModemLease(key, run);
			},
			mmState: async (id) => {
				if (isModemMutationHeld(KEY) && leases === 1) health = dead();
				return (await base.mmState?.(id)) ?? mmState;
			},
		});
		// The native path answered at 75 s: the outage restarts from 90 s.
		expect(await pollUntil(165_000)).toEqual([150_000]);
	});

	test("an outage that ends during the owner reads is forgotten even when the device lookup fails", async () => {
		others = [eth()];
		health = dead();
		duringLeasedReads(() => {
			health = record({ state: "up" }, wall);
			// `nmcli device status` fails for this poll.
			lookupFails = true;
		});
		expect(await pollUntil(75_000)).toEqual([]);
		lookupFails = false;
		health = dead();
		// Down again from 90 s: a new outage with its own 60 s hold.
		expect(await pollUntil(165_000)).toEqual([150_000]);
	});

	test("between streams the link's traffic is not consulted", async () => {
		others = [eth()];
		health = dead();
		carrying = { wwan0: "carrying" };
		expect(await pollUntil(120_000)).toEqual([75_000]);
	});

	test("the same modem's translator or a tunnel is not an independent uplink", async () => {
		health = dead();
		others = [
			record({ iface: "clat7", kind: "other", state: "up" }, wall),
			record({ iface: "wg0", kind: "other", state: "up" }, wall),
		];
		const at = await pollUntil(DEAD_BEARER_ALONE_HOLD_MS + 30_000);
		expect(at).toEqual([DEAD_BEARER_ALONE_HOLD_MS + 15_000]);
	});

	/*
	  An IPv6-only modem with a live CLAT translation carries an IPv4 stream
	  through its clat TUN, so the TUN's own health record is the evidence. A
	  dead bearer keeps the translator's lease up for minutes; skipping such a
	  modem left it dead for that whole time and then for the hold again.
	*/
	test("a translated modem is judged by its translator: a live translator keeps it", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunUp();
		health = dead();
		expect(await pollUntil(3_600_000)).toEqual([]);
	});

	test("a translated modem whose translator and native path both fail is reconnected", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = dead();
		expect(await pollUntil(120_000)).toEqual([75_000]);
		expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
	});

	test("a translated modem whose native IPv6 still answers is not reconnected", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = record({ state: "up" }, wall);
		expect(await pollUntil(3_600_000)).toEqual([]);
	});

	/*
	  A native record that reads `up` but stopped refreshing is unknown, not an
	  answer: the veto lifts and the translator's record decides, as it does for
	  a translated modem with no native record at all.
	*/
	test("a stale native `up` does not veto a translated modem's reconnect", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = record({ state: "up" }, wall - 3_600_000);
		healthFrozen = true;
		expect(await pollUntil(120_000)).toEqual([75_000]);
		expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
	});

	test("the native veto lifts once its record stops refreshing", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = record({ state: "up" }, wall);
		// Native IPv6 answers for five minutes, then its record goes quiet.
		expect(await pollUntil(300_000)).toEqual([]);
		healthFrozen = true;
		// Stale from 315 s (staleAt is not after the wall clock), then the hold.
		expect(await pollUntil(420_000)).toEqual([375_000]);
	});

	test("an expired translator outage is not evidence once the native veto lifts", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = record({ state: "up" }, wall);
		expect(await pollUntil(300_000)).toEqual([]);
		// Both records go quiet while the lease stays usable; the bearer may
		// have recovered after the last probe.
		healthFrozen = true;
		tunFrozen = true;
		expect(await pollUntil(3_600_000)).toEqual([]);
	});

	test("a translator outage that goes quiet mid-hold restarts the hold", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = dead();
		// The outage is first seen at 15 s; at 45 s, short of the hold, the
		// translator's record stops refreshing.
		expect(await pollUntil(45_000)).toEqual([]);
		tunFrozen = true;
		expect(await pollUntil(90_000)).toEqual([]);
		// Fresh again from 105 s: the hold counts from there.
		tunFrozen = false;
		expect(await pollUntil(200_000)).toEqual([165_000]);
	});

	test("a translator outage that expires under the lease restarts the hold", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = dead();
		// The owner reads at 75 s take a second, and the translator's record
		// expires in between: the reread under the lease sees no outage.
		setDeadBearerDepsForTest({
			...deps(),
			nmState: async () => {
				if (now === 75_000) {
					now += 1_000;
					wall += 1_000;
				}
				return "100";
			},
		});
		expect(await pollUntil(60_000)).toEqual([]);
		now += 15_000;
		wall += 15_000;
		tunHealth = { ...tunDead(), staleAt: wall + 1_000 };
		others = [eth()];
		await runDeadBearerRecovery();
		expect(now).toBe(76_000);
		expect(calls).toEqual([]);
		// Fresh failures again from 91 s: a new hold, not the one from 15 s.
		expect(await pollUntil(151_000)).toEqual([151_000]);
	});

	test("an expired translator `up` does not reset the reconnect spacing", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = dead();
		expect(await pollUntil(510_000)).toEqual([
			75_000, 150_000, 270_000, 510_000,
		]);
		// Up for 90 s, then quiet before the five minutes that reset spacing.
		tunHealth = tunUp();
		expect(await pollUntil(600_000)).toEqual([]);
		tunFrozen = true;
		expect(await pollUntil(840_000)).toEqual([]);
		tunFrozen = false;
		tunHealth = tunDead();
		// The fifth reconnect keeps its 480 s spacing from 510 s.
		expect(await pollUntil(990_000)).toEqual([990_000]);
		// Five minutes of fresh `up` reset it; the next outage needs only the hold.
		tunHealth = tunUp();
		expect(await pollUntil(1_305_000)).toEqual([]);
		tunHealth = tunDead();
		expect(await pollUntil(1_380_000)).toEqual([1_380_000]);
	});

	test("a translated modem with no record for its translator yet is left alone", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		others = [eth(), record({ iface: "clat9", kind: "other", state: "down" })];
		health = dead();
		// clat7 is the translation, but only an unrelated TUN has a record.
		expect(await pollUntil(600_000)).toEqual([]);
	});

	test("a stream the translator carries vetoes the reconnect", async () => {
		others = [eth()];
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = dead();
		streaming = true;
		// linkCarryingState folds the translator's rows into its modem.
		carrying = { wwan0: "carrying" };
		expect(await pollUntil(3_600_000)).toEqual([]);
	});

	test("the outage keeps its start when the translator's lease runs out", async () => {
		// Alone, as in the harness: no other uplink, the dead bearer keeps the
		// lease up for about 210 s, then the translation is withdrawn.
		clatParents = { clat7: "wwan0" };
		tunHealth = tunDead();
		health = dead();
		const reconnectedAt: number[] = [];
		while (now < DEAD_BEARER_ALONE_HOLD_MS + 60_000) {
			now += 15_000;
			wall += 15_000;
			health = dead();
			if (now >= 210_000) {
				clatParents = {};
				tunHealth = undefined;
			} else tunHealth = tunDead();
			const before = calls.length;
			await runDeadBearerRecovery();
			if (calls.length > before) reconnectedAt.push(now);
		}
		expect(reconnectedAt).toEqual([DEAD_BEARER_ALONE_HOLD_MS + 15_000]);
	});

	describe("after a network-type write", () => {
		const up = () => record({ state: "up" }, wall);

		beforeEach(() => {
			// A manual profile that has not answered a probe: the ordinary recovery
			// does not touch it.
			autoconnect = "yes";
			others = [eth()];
			health = dead();
			requests.set(KEY, "network-type");
		});

		test("a modem left without data is reconnected, then ModemManager is restarted once, and that is all", async () => {
			const at = await pollUntil(3_600_000);

			expect(calls).toEqual([
				`down ${UUID}`,
				`up ${UUID} 45`,
				"restart ModemManager",
			]);
			// The restart follows one hold after the reconnect itself.
			expect(at).toEqual([60_000, 105_000]);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(dials.get(KEY)).toBe(105_000);
		});

		test("data that returns after the reconnect ends the check without a ModemManager restart", async () => {
			onConnect = () => {
				health = up();
			};
			await pollUntil(60_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			// Up, but the settle has not gone by yet.
			await pollUntil(60_000 + DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				reconnectedAt: 60_000,
			});
			await pollUntil(60_000 + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();

			// The check is over. Once the profile has answered on the connection it
			// has now, a later outage gets the ordinary reconnects, never a
			// ModemManager restart.
			await pollUntil(now + 15_000);
			calls = [];
			onConnect = undefined;
			health = dead();
			await pollUntil(3_600_000);
			expect(calls.slice(0, 2)).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(calls).not.toContain("restart ModemManager");
		});

		test("a write that kept the data path ends the check with nothing done", async () => {
			health = up();
			await pollUntil(DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(DATA_CHECK_SETTLE_MS + 15_000);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(calls).toEqual([]);
			expect(broadcasts).toEqual([]);
		});

		test("ModemManager is not restarted as soon as the modem has a network again", async () => {
			await pollUntil(60_000);
			registration = "searching";
			expect(await pollUntil(195_000)).toEqual([]);
			registration = "home";
			// First seen with a network at 210 s.
			expect(await pollUntil(300_000)).toEqual([
				210_000 + DATA_CHECK_SETTLE_MS,
			]);
			expect(calls.at(-1)).toBe("restart ModemManager");
		});

		test("a modem that loses its network while the restart reads it gets a new hold too", async () => {
			await pollUntil(90_000);
			// The poll's own read is the first, the one under the lease the second.
			let reads = 0;
			onOwnerRead = () => {
				if (++reads === 2) registration = "searching";
			};
			expect(await pollUntil(105_000)).toEqual([]);
			expect(registration).toBe("searching");
			registration = "home";
			expect(await pollUntil(240_000)).toEqual([
				120_000 + DATA_CHECK_SETTLE_MS,
			]);
			expect(calls.at(-1)).toBe("restart ModemManager");
		});

		test("ModemManager is not restarted while a stream runs, and is once it has ended", async () => {
			await pollUntil(60_000);
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			await pollUntil(300_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(isModemMutationHeld()).toBe(false);

			streaming = false;
			const at = await pollUntil(600_000);
			expect(calls.at(-1)).toBe("restart ModemManager");
			expect(calls).toHaveLength(3);
			expect(at).toHaveLength(1);
		});

		test("ModemManager is not restarted while a stream is being started", async () => {
			await pollUntil(90_000);
			const start = tryAcquireLifecycle("streaming");
			expect(start.admitted).toBe(true);
			await pollUntil(300_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			if (start.admitted) start.lease.release();
			// A stream being started counts as one that runs: one hold after the
			// first poll that finds it gone (315 s).
			expect(await pollUntil(360_000)).toEqual([360_000]);
			expect(calls.at(-1)).toBe("restart ModemManager");
		});

		test("ModemManager is not restarted while the disruptive-action gate refuses, and is once it allows", async () => {
			await pollUntil(60_000);
			gate = { allowed: false, reason: "update_in_progress" };
			await pollUntil(300_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(
				runningDataPathCheck(KEY)?.modemManagerRestartedAt,
			).toBeUndefined();

			gate = { allowed: true };
			const at = await pollUntil(330_000);
			expect(calls.at(-1)).toBe("restart ModemManager");
			expect(at).toEqual([315_000]);
		});

		test("a restart the reservation refuses at the last moment is no step, and no link is ever marked for it", async () => {
			const marks: string[] = [];
			setDeadBearerDepsForTest({
				...deps(),
				markPending: (ifnames, pending) => {
					if (calls.includes(`up ${UUID} 45`))
						marks.push(`${pending ? "mark" : "lift"} ${ifnames.join(",")}`);
					setLinkTeardownPending(ifnames, pending);
				},
			});
			restartResult = "refused";
			await pollUntil(105_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(
				runningDataPathCheck(KEY)?.modemManagerRestartedAt,
			).toBeUndefined();
			// Not marked and lifted again: a running stream's link list must
			// never be built without the links for a restart that is not sent.
			expect(marks.filter((mark) => mark.startsWith("mark"))).toEqual([]);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(dials.get(KEY)).toBe(60_000);

			restartResult = "restarted";
			await pollUntil(120_000);
			expect(runningDataPathCheck(KEY)?.modemManagerRestartedAt).toBe(120_000);
			expect(marks).toContain("mark wwan0");
		});

		test("a Start admitted after the reads holds the restart back: nothing is sent and no link is marked", async () => {
			let start: ReturnType<typeof tryAcquireLifecycle> | undefined;
			setDeadBearerDepsForTest({
				...deps(),
				restartModemManager: async (begin) => {
					// The gate still reads no stream; the Start holds the link set.
					start ??= tryAcquireLifecycle("streaming");
					if (!begin()) return "refused";
					calls.push("restart ModemManager");
					return "restarted";
				},
			});
			await pollUntil(105_000);
			expect(start?.admitted).toBe(true);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
			expect(
				runningDataPathCheck(KEY)?.modemManagerRestartedAt,
			).toBeUndefined();

			// Its stream runs and is over again before the next poll. That one
			// counts it (120 s) and so does the one after, as after a stream that
			// was seen running: one more hold from there, then the step.
			if (start?.admitted) {
				countStartedStream();
				start.lease.release();
			}
			expect(await pollUntil(240_000)).toEqual([180_000]);
			expect(calls.at(-1)).toBe("restart ModemManager");
		});

		test("a stream that came and went while the restart read the modem holds the restart back", async () => {
			await pollUntil(90_000);
			// The poll's own read of the modem is the first, the restart's read
			// under its lease the second. The stream runs and is over again
			// during that one: the gate was asked before it and the reservation
			// is asked after it, and both find no stream.
			let reads = 0;
			let start: ReturnType<typeof tryAcquireLifecycle> | undefined;
			onOwnerRead = () => {
				reads++;
				if (reads !== 2) return;
				start = tryAcquireLifecycle("streaming");
				if (!start.admitted) return;
				countStartedStream();
				start.lease.release();
			};
			await pollUntil(105_000);
			onOwnerRead = undefined;
			expect(start?.admitted).toBe(true);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(runningDataPathCheck(KEY)).toMatchObject({ streamAt: 105_000 });

			// The poll after that look counts as well (120 s), then one hold.
			expect(await pollUntil(240_000)).toEqual([165_000]);
			expect(calls.at(-1)).toBe("restart ModemManager");
		});

		test("while a stream runs the check does not reconnect the manual profile, and does once it has ended", async () => {
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			await pollUntil(600_000 - 60_000);
			expect(calls).toEqual([]);
			expect(runningDataPathCheck(KEY)).toBeDefined();

			streaming = false;
			const at = await pollUntil(600_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			// One hold after the first poll that sees the stream gone (555 s).
			expect(at).toEqual([600_000]);
		});

		test("the failures the ModemManager restart starts from are counted when it is sent", async () => {
			setDeadBearerDepsForTest({
				...deps(),
				restartModemManager: async (begin) => {
					// Two more failed rounds before the reservation is granted.
					deadFailures += 2;
					health = dead();
					if (!begin()) return "refused";
					calls.push("restart ModemManager");
					return "restarted";
				},
			});
			await pollUntil(105_000);
			expect(calls.at(-1)).toBe("restart ModemManager");
			expect(runningDataPathCheck(KEY)?.stepFailures).toBe(deadFailures);
		});

		test("the failures a step starts from are counted at its dispatch, not at the read before it", async () => {
			setDeadBearerDepsForTest({
				...deps(),
				resolveDevice: async () => {
					// Two more failed rounds while the device is looked up.
					deadFailures += 2;
					health = dead();
					return "cdc-wdm0";
				},
			});
			await pollUntil(60_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(runningDataPathCheck(KEY)?.stepFailures).toBe(deadFailures);
		});

		test("the restart command's budget fits inside the hold a Stream Start waits for", () => {
			expect(MODEM_MANAGER_RESTART_TIMEOUT_MS).toBeLessThan(
				LINK_TEARDOWN_MAX_HOLD_MS,
			);
		});

		test("during the restart a Start waits, and every modem link stays out of the bond until it reads settled", async () => {
			setModem(3, { ...modem(), ifname: "wwan1" });
			const seen: Record<string, unknown> = {};
			onRestart = async () => {
				seen.holder = currentLifecycleHolder();
				seen.settled = linkTeardownSettled() === undefined;
				seen.pending = [
					isLinkTeardownPending("wwan0"),
					isLinkTeardownPending("wwan1"),
				];
			};
			await pollUntil(105_000);
			expect(calls.at(-1)).toBe("restart ModemManager");
			expect(seen).toEqual({
				holder: "modem-transition",
				settled: false,
				pending: [true, true],
			});
			// The hold ended with the command; the links stay out of the bond.
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			expect(isLinkTeardownPending("wwan1")).toBe(true);
			// The next poll reads their devices settled.
			await pollUntil(120_000);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
			expect(isLinkTeardownPending("wwan1")).toBe(false);
		});

		test("a restart whose command did not finish keeps the links out of the bond too", async () => {
			restartResult = "failed";
			await pollUntil(105_000);
			expect(isLinkTeardownPending("wwan0")).toBe(true);
			// It counts as the check's step: it is not sent again.
			expect(runningDataPathCheck(KEY)?.modemManagerRestartedAt).toBe(105_000);
		});

		test("a poll that began inside the bound takes no step after it", async () => {
			// The check begins at the first poll, at 15 s.
			const due = DATA_CHECK_BOUND_MS + 15_000;
			setDeadBearerDepsForTest({
				...deps(),
				// The reads of the due poll take a second: past the bound.
				nmState: async () => {
					if (now === due) {
						now += 1_000;
						wall += 1_000;
					}
					return "100";
				},
			});
			// A record that stopped refreshing is no outage. It refreshes again
			// with the hold due exactly at the bound.
			healthFrozen = true;
			await pollUntil(DATA_CHECK_BOUND_MS - 45_000);
			healthFrozen = false;
			await pollUntil(due - 15_000);
			expect(calls).toEqual([]);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			now = due;
			wall += 15_000;
			deadFailures += 3;
			health = dead();
			others = [eth()];
			await runDeadBearerRecovery();
			expect(now).toBe(due + 1_000);
			expect(calls).toEqual([]);
		});

		test("a ModemManager restart whose reservation comes after the bound is not sent, and marks no link", async () => {
			const due = DATA_CHECK_BOUND_MS + 15_000;
			let looks = 0;
			setDeadBearerDepsForTest({
				...deps(),
				// The reservation is reached only after the bound: the last look
				// under it has to say no.
				restartModemManager: async (begin) => {
					now += 1_000;
					wall += 1_000;
					looks += 1;
					if (!begin()) return "refused";
					calls.push("restart ModemManager");
					return "restarted";
				},
			});
			await pollUntil(60_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			// The gate holds the restart off until the last poll inside the bound.
			gate = { allowed: false, reason: "update_in_progress" };
			await pollUntil(due - 15_000);
			gate = { allowed: true };
			now = due;
			wall += 15_000;
			deadFailures += 3;
			health = dead();
			await runDeadBearerRecovery();
			expect(looks).toBe(1);
			expect(now).toBe(due + 1_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(isLinkTeardownPending("wwan0")).toBe(false);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(
				runningDataPathCheck(KEY)?.modemManagerRestartedAt,
			).toBeUndefined();
		});

		test("a check ends at its bound although its modem is gone", async () => {
			await pollUntil(15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			removeModem(2);
			await pollUntil(DATA_CHECK_BOUND_MS + 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(DATA_CHECK_BOUND_MS + 30_000);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
		});

		test("a check that runs out with the data still dead says so as a warning", async () => {
			const warn = spyOn(logger, "warn");
			const info = spyOn(logger, "info");
			try {
				// Update work holds the gate: the reconnect runs, the ModemManager
				// restart never.
				gate = { allowed: false, reason: "update_in_progress" };
				await pollUntil(DATA_CHECK_BOUND_MS + 30_000);
				const ended = "modem data path check ended without an answer";
				expect(warn.mock.calls.filter(([text]) => text === ended)).toEqual([
					[ended, { stableKey: KEY, cause: "network-type", noData: true }],
				]);
				expect(info.mock.calls.filter(([text]) => text === ended)).toEqual([]);
			} finally {
				warn.mockRestore();
				info.mockRestore();
			}
		});

		test("another modem on the same port ends the check and gets none of its steps", async () => {
			identityTag = "first";
			await pollUntil(30_000);
			expect(runningDataPathCheck(KEY)).toMatchObject({ identity: "first" });
			expect(getModem(2)?.data_path_lost).toBe(true);
			// Unplugged and replaced within the bound: a manual profile on a dead
			// path, and nothing was changed on this modem.
			identityTag = "second";
			await pollUntil(3_600_000);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(calls).toEqual([]);
		});

		test("a modem whose identity is not known yet keeps its check", async () => {
			await pollUntil(30_000);
			identityTag = "first";
			await pollUntil(60_000);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				identity: "first",
				reconnectedAt: 60_000,
			});
		});

		test("a check that never gets an answer ends at its bound", async () => {
			// The record stopped refreshing, so nothing may be done and nothing
			// is known.
			healthFrozen = true;
			await pollUntil(DATA_CHECK_BOUND_MS + 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(DATA_CHECK_BOUND_MS + 30_000);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(calls).toEqual([]);
		});

		test("a check does not run out under a stream, and takes its steps once it has ended", async () => {
			// A stream of half an hour, three times the bound, on a link the
			// sender reports idle. On a manual profile nothing else acts.
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			await pollUntil(3 * DATA_CHECK_BOUND_MS);
			expect(calls).toEqual([]);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				streamAt: 3 * DATA_CHECK_BOUND_MS,
			});

			streaming = false;
			const at = await pollUntil(4 * DATA_CHECK_BOUND_MS);
			expect(calls).toEqual([
				`down ${UUID}`,
				`up ${UUID} 45`,
				"restart ModemManager",
			]);
			// One hold after the first poll that sees the stream gone, then one
			// after the reconnect.
			const gone = 3 * DATA_CHECK_BOUND_MS + 15_000;
			expect(at).toEqual([
				gone + DATA_CHECK_SETTLE_MS,
				gone + 2 * DATA_CHECK_SETTLE_MS,
			]);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
		});

		test("a link that reads up under a stream passes the check only after it", async () => {
			health = up();
			streaming = true;
			await pollUntil(300_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();

			streaming = false;
			// The first poll without the stream is at 315 s; the settle counts
			// from there.
			await pollUntil(315_000 + DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(315_000 + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(calls).toEqual([]);
		});

		test("a stream that starts while the poll reads the modem holds the verdict back", async () => {
			health = up();
			await pollUntil(DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			// The poll took its look at the stream and its sample of the link,
			// both without a stream. The Start comes during the reads after them.
			onOwnerRead = () => {
				streaming = true;
				carrying = { wwan0: "not_carrying" };
			};
			await pollUntil(DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				streamAt: DATA_CHECK_SETTLE_MS,
			});

			onOwnerRead = undefined;
			await pollUntil(300_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			streaming = false;
			await pollUntil(315_000 + DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(315_000 + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(calls).toEqual([]);
		});

		test("a stream that comes and goes while the poll reads the modem holds the verdict back", async () => {
			health = up();
			await pollUntil(DATA_CHECK_SETTLE_MS - 15_000);
			// It runs and is over again before the reads return: no poll sees it
			// run, and the record now holds what it counted under it.
			let start: ReturnType<typeof tryAcquireLifecycle> | undefined;
			onOwnerRead = () => {
				if (start !== undefined) return;
				start = tryAcquireLifecycle("streaming");
				if (!start.admitted) return;
				countStartedStream();
				start.lease.release();
			};
			await pollUntil(DATA_CHECK_SETTLE_MS);
			expect(start?.admitted).toBe(true);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				streamAt: DATA_CHECK_SETTLE_MS,
			});
			// The poll after it counts as well, then one settle.
			const seen = DATA_CHECK_SETTLE_MS + 15_000;
			await pollUntil(seen + DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(seen + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
		});

		test("a stream admitted before a poll and over before the next holds the verdict back", async () => {
			health = up();
			await pollUntil(15_000);
			// The poll at 30 s finds the Start still under way, which counts as a
			// stream that runs. It then runs and ends unseen.
			const start = tryAcquireLifecycle("streaming");
			expect(start.admitted).toBe(true);
			await pollUntil(30_000);
			if (start.admitted) start.lease.release();
			await pollUntil(45_000);
			expect(runningDataPathCheck(KEY)).toMatchObject({ streamAt: 45_000 });
			await pollUntil(45_000 + DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(45_000 + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
		});

		test("a stream that goes live long after it was admitted holds the verdict back", async () => {
			health = up();
			await pollUntil(15_000);
			// The launch retries for most of a minute. All that time the stream
			// is admitted and not live, and the admission is three polls old
			// when it runs at last.
			const start = tryAcquireLifecycle("streaming");
			expect(start.admitted).toBe(true);
			await pollUntil(60_000);
			if (start.admitted) start.lease.release();
			// Live and over again between two polls.
			streaming = true;
			streaming = false;
			await pollUntil(75_000);
			expect(runningDataPathCheck(KEY)).toMatchObject({ streamAt: 75_000 });
			await pollUntil(75_000 + DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(75_000 + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(calls).toEqual([]);
		});

		test("a preparation-owned profile gets the same steps", async () => {
			autoconnect = "no";
			await pollUntil(3_600_000);
			expect(calls.slice(0, 3)).toEqual([
				`down ${UUID}`,
				`up ${UUID} 45`,
				"restart ModemManager",
			]);
			// After the check the ordinary recovery owns it again, on its spacing.
			expect(calls.filter((call) => call === "restart ModemManager")).toEqual([
				"restart ModemManager",
			]);
		});
	});

	describe("after a module restart", () => {
		beforeEach(() => {
			autoconnect = "yes";
			others = [eth()];
		});

		test("a registered modem whose profile stayed inactive is brought up", async () => {
			moduleRestartAt = 1_700_000_000_000;
			nmState = "30";
			mmState = "registered";
			device = { state: "30", connection: undefined };
			onConnect = () => {
				nmState = "100";
				health = record({ state: "up" }, wall);
			};

			const at = await pollUntil(60_000);

			expect(at).toEqual([60_000]);
			expect(calls.at(-1)).toBe(`up ${UUID} 45`);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				cause: "module-restart",
			});
			await pollUntil(60_000 + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(calls).not.toContain("restart ModemManager");
		});

		test("the same restart starts one check, a later restart a new one", async () => {
			moduleRestartAt = 1_700_000_000_000;
			health = record({ state: "up" }, wall);
			await pollUntil(DATA_CHECK_SETTLE_MS + 15_000);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			await pollUntil(300_000);
			expect(runningDataPathCheck(KEY)).toBeUndefined();

			moduleRestartAt = 1_700_000_600_000;
			await pollUntil(315_000);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				cause: "module-restart",
				since: 315_000,
			});
		});

		test("a check armed while a stream runs knows of it, also when the stream is gone by the next poll", async () => {
			health = record({ state: "up" }, wall);
			streaming = true;
			moduleRestartAt = 1_700_000_000_000;
			// Right after its restart the modem is still scanning, so this poll
			// arms the check and reads nothing about the modem.
			setModem(2, { ...modem(), is_scanning: true });
			await pollUntil(15_000);
			expect(runningDataPathCheck(KEY)).toMatchObject({
				since: 15_000,
				streamAt: 15_000,
			});
			expect(ownerReads).toBe(0);
			setModem(2, modem());
			// The stream ends, and the next poll comes late: a settle after the
			// check was armed, with the record still as the stream left it.
			streaming = false;
			now += DATA_CHECK_SETTLE_MS - 15_000;
			wall += DATA_CHECK_SETTLE_MS - 15_000;
			const late = 15_000 + DATA_CHECK_SETTLE_MS;
			await pollUntil(late);
			expect(runningDataPathCheck(KEY)).toMatchObject({ streamAt: late });
			await pollUntil(late + DATA_CHECK_SETTLE_MS - 15_000);
			expect(runningDataPathCheck(KEY)).toBeDefined();
			await pollUntil(late + DATA_CHECK_SETTLE_MS);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
		});

		test("a profile someone took down is not dialled back, although it autoconnects", async () => {
			moduleRestartAt = 1_700_000_000_000;
			nmState = "30";
			mmState = "registered";
			device = { state: "30", connection: undefined };
			// NetworkManager: "Device disconnected by user or client".
			nmReason = "39";
			await pollUntil(DATA_CHECK_BOUND_MS + 30_000);
			expect(calls).toEqual([]);
		});

		test("a modem with no data after it is reconnected whoever owns its profile", async () => {
			moduleRestartAt = 1_700_000_000_000;
			health = dead();
			expect(await pollUntil(60_000)).toEqual([60_000]);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
		});
	});

	describe("the row of a modem whose bearer carries nothing", () => {
		const up = () => record({ state: "up" }, wall);

		test("says so from the first poll that sees it, for a manual profile too", async () => {
			autoconnect = "yes";
			others = [eth()];
			health = dead();
			await pollUntil(15_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			expect(broadcasts).toEqual([[2]]);
			// Unchanged: not published again.
			await pollUntil(300_000);
			expect(broadcasts).toEqual([[2]]);
			expect(calls).toEqual([]);
		});

		test("is cleared, and published, once the link reads up again", async () => {
			health = dead();
			await pollUntil(15_000);
			health = up();
			await pollUntil(30_000);
			// `false`, not absent: a status-only frame has to carry the change.
			expect(getModem(2)?.data_path_lost).toBe(false);
			expect(broadcasts).toEqual([[2], [2]]);
		});

		test("stays while a check's reconnect swaps the interface and its record with it", async () => {
			// As measured: ModemManager listed the dead session as connected
			// throughout, and the record came back down some seconds later.
			requests.set(KEY, "network-type");
			health = dead();
			await pollUntil(60_000);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			expect(getModem(2)?.data_path_lost).toBe(true);
			health = undefined;
			nmState = "30";
			await pollUntil(90_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			expect(broadcasts).toEqual([[2]]);
		});

		test("without a check, a session that reads down ends it after the settle", async () => {
			health = dead();
			await pollUntil(15_000);
			health = undefined;
			nmState = "30";
			await pollUntil(30_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			await pollUntil(15_000 + DATA_CHECK_SETTLE_MS + 15_000);
			expect(getModem(2)?.data_path_lost).toBe(false);
		});

		test("stays after a check that ended with no data, while the session reads up and no probe gets through", async () => {
			autoconnect = "yes";
			others = [eth()];
			requests.set(KEY, "network-type");
			health = dead();
			await pollUntil(300_000);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
			expect(getModem(2)?.data_path_lost).toBe(true);
			// The record goes away, or comes back untested: still no evidence.
			health = undefined;
			await pollUntil(900_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			health = record(
				{ state: "up", probes: { successes: 0, failures: 2 } },
				wall,
			);
			healthFrozen = true;
			now += 5_000;
			await refreshDataPathLost();
			expect(getModem(2)?.data_path_lost).toBe(true);
			expect(broadcasts).toEqual([[2]]);
		});

		test("stays when ModemManager's state cannot be read or changes during the recovery", async () => {
			requests.set(KEY, "network-type");
			health = dead();
			await pollUntil(15_000);
			health = undefined;
			mmState = undefined;
			await pollUntil(30_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			mmState = "enabled";
			await pollUntil(45_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
		});

		test("goes when the modem has no profile any more", async () => {
			health = dead();
			await pollUntil(15_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			const { config: _profile, ...bare } = getModem(2) as Modem;
			setModem(2, bare);
			await pollUntil(30_000);
			expect(getModem(2)?.data_path_lost).toBe(false);
			expect(broadcasts).toEqual([[2], [2]]);
		});

		test("stays on an inhibited modem until it can be read again", async () => {
			health = dead();
			await pollUntil(15_000);
			setModem(2, { ...(getModem(2) as Modem), inhibit: true });
			await pollUntil(60_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
		});

		test("follows the modem to its new id before the roster is published", async () => {
			health = dead();
			await pollUntil(15_000);
			// ModemManager restarted: the same modem, on the same port, as id 5.
			removeModem(2);
			setModem(5, modem());
			setModem(6, { ...modem(), ifname: "wwan1" });
			stableKeys = { 5: KEY, 6: `${KEY}.2` };
			expect(getModem(5)?.data_path_lost).toBeUndefined();

			carryDataPathLost();

			expect(getModem(5)?.data_path_lost).toBe(true);
			// A modem whose path was never lost is not touched.
			expect("data_path_lost" in (getModem(6) as Modem)).toBe(false);
		});

		test("does not pass to another modem plugged into the same port", async () => {
			identityTag = "first";
			health = dead();
			await pollUntil(15_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			removeModem(2);
			setModem(5, modem());
			stableKeys = { 5: KEY };
			identityTag = "second";

			carryDataPathLost();

			expect("data_path_lost" in (getModem(5) as Modem)).toBe(false);
		});

		test("a session that reads up without an address says so on its second sight", async () => {
			setModem(2, {
				...modem(),
				status: {
					connection: "connected",
					network_type: "4g",
					signal: 60,
					roaming: false,
				},
			});
			health = record(
				{
					state: "down",
					reason: "definitive_loss",
					probes: { successes: 0, failures: 0 },
				},
				wall,
			);
			// NetworkManager can read activated a moment before health has seen
			// the new address, so one sight is not enough.
			await pollUntil(15_000);
			expect(getModem(2)?.data_path_lost).toBeUndefined();
			await pollUntil(30_000);
			expect(getModem(2)?.data_path_lost).toBe(true);
			expect(broadcasts).toEqual([[2]]);
		});

		test("a modem that is simply offline has no address either, and is not read for it", async () => {
			health = record(
				{
					state: "down",
					reason: "definitive_loss",
					probes: { successes: 0, failures: 0 },
				},
				wall,
			);
			await pollUntil(60_000);
			expect(ownerReads).toBe(0);
			expect(getModem(2)?.data_path_lost).toBeUndefined();
		});

		test("is not claimed while the bearer is not activated or the modem not registered", async () => {
			health = dead();
			nmState = "30";
			await pollUntil(30_000);
			nmState = "100";
			mmState = "searching";
			await pollUntil(60_000);
			expect(getModem(2)?.data_path_lost).toBeUndefined();
			expect(broadcasts).toEqual([]);
		});

		test("a modem that was never lost carries no flag", async () => {
			health = up();
			await pollUntil(60_000);
			expect(getModem(2) && "data_path_lost" in (getModem(2) as Modem)).toBe(
				false,
			);
		});

		test("is re-judged at once when health reads a link down or up, not only on the poll", async () => {
			let listener: (records: readonly UplinkHealthRecord[]) => void = () => {
				throw new Error("not subscribed");
			};
			const unsubscribe = watchDataPathHealth((added) => {
				listener = added;
				return () => true;
			});
			const settle = async () => {
				for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			};

			health = dead();
			listener([health]);
			await settle();
			expect(getModem(2)?.data_path_lost).toBe(true);
			expect(broadcasts).toEqual([[2]]);
			// The same set of down links again (only counters moved): no new reads.
			const reads = ownerReads;
			health = dead();
			listener([health]);
			await settle();
			expect(ownerReads).toBe(reads);

			health = up();
			listener([health]);
			await settle();
			expect(getModem(2)?.data_path_lost).toBe(false);
			expect(broadcasts).toEqual([[2], [2]]);
			// It only reads and publishes: no step is ever taken from here.
			expect(calls).toEqual([]);
			unsubscribe();
		});

		test("is re-judged at once when a link that had lost its interface answers again", async () => {
			let listener: (records: readonly UplinkHealthRecord[]) => void = () => {
				throw new Error("not subscribed");
			};
			const unsubscribe = watchDataPathHealth((added) => {
				listener = added;
				return () => true;
			});
			const settle = async () => {
				for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			};
			health = dead();
			listener([health]);
			await settle();
			expect(getModem(2)?.data_path_lost).toBe(true);
			// The interface goes away and comes back, as over a ModemManager
			// restart: health no longer reads it down on failed probes.
			health = record({ state: "down", reason: "definitive_loss" });
			listener([health]);
			await settle();
			expect(getModem(2)?.data_path_lost).toBe(true);

			health = up();
			listener([health]);
			await settle();

			expect(getModem(2)?.data_path_lost).toBe(false);
			unsubscribe();
		});

		test("a refresh takes no recovery step", async () => {
			health = dead();
			now = 3_600_000;
			await refreshDataPathLost();
			await refreshDataPathLost();
			expect(getModem(2)?.data_path_lost).toBe(true);
			expect(broadcasts).toEqual([[2]]);
			expect(calls).toEqual([]);
		});
	});

	/*
	 * A used-up or blocked prepaid SIM: the carrier answers every request with a
	 * redirect or its own page. Health's own engine judges the rounds here.
	 */
	describe("the row of a modem whose carrier answers with its own web page", () => {
		let engine: UplinkHealthEngine;
		let listener: (records: readonly UplinkHealthRecord[]) => void;
		let unsubscribe: () => void;

		beforeEach(() => {
			engine = new UplinkHealthEngine();
			healthFrozen = true;
			unsubscribe = watchDataPathHealth((added) => {
				listener = added;
				return () => true;
			});
		});

		afterEach(() => unsubscribe());

		/** Health's rounds on the modem's link, one every 5 s, as the row sees them. */
		async function rounds(
			outcome: UplinkHealthOutcome,
			count = 1,
		): Promise<void> {
			for (let round = 0; round < count; round++) {
				now += 5_000;
				wall += 5_000;
				health = engine.observe({
					iface: "wwan0",
					kind: "cellular",
					outcome,
					now: wall,
				});
				listener([health]);
				for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			}
		}

		const lost = () => getModem(2)?.data_path_lost;

		test("names the page once three rounds in a row got one", async () => {
			await rounds("success", 5);
			await rounds("captive_portal", 2);
			expect(lost()).toBeUndefined();
			expect(ownerReads).toBe(0);

			await rounds("captive_portal");
			expect(lost()).toBe("carrier_page");
			expect(broadcasts).toEqual([[2]]);

			// Unchanged: not published again, by the rounds or the poll.
			await rounds("captive_portal", 60);
			await runDeadBearerRecovery();
			expect(lost()).toBe("carrier_page");
			expect(broadcasts).toEqual([[2]]);
		});

		test("odd pages between good rounds say nothing", async () => {
			for (let turn = 0; turn < 20; turn++) {
				await rounds("captive_portal", 2);
				await rounds("success");
				await runDeadBearerRecovery();
			}
			expect(lost()).toBeUndefined();
			expect(ownerReads).toBe(0);
		});

		test("stays through a round without any answer", async () => {
			await rounds("captive_portal", 3);
			await rounds("failure");
			await runDeadBearerRecovery();
			expect(lost()).toBe("carrier_page");
			await rounds("captive_portal", 4);
			await rounds("failure", 2);
			await rounds("captive_portal", 4);
			expect(lost()).toBe("carrier_page");
			expect(broadcasts).toEqual([[2]]);
		});

		test("is taken back at once when the link reads up again", async () => {
			await rounds("captive_portal", 3);
			await rounds("success", 4);
			expect(lost()).toBe("carrier_page");
			await rounds("success");
			expect(lost()).toBe(false);
			expect(broadcasts).toEqual([[2], [2]]);
		});

		test("follows what the path does now: silence or a lost address is no page", async () => {
			await rounds("captive_portal", 3);
			await rounds("failure", 3);
			expect(lost()).toBe(true);
			await rounds("captive_portal", 2);
			expect(lost()).toBe(true);
			await rounds("captive_portal");
			expect(lost()).toBe("carrier_page");
			await rounds("definitive_loss");
			expect(lost()).toBe(true);
			expect(broadcasts).toEqual([[2], [2], [2], [2]]);
		});

		test("stands during a stream only while the link carries none of it", async () => {
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			await rounds("captive_portal", 3);
			expect(lost()).toBe("carrier_page");
			carrying = { wwan0: "carrying" };
			await runDeadBearerRecovery();
			expect(lost()).toBe(false);
		});

		test("goes when the modem has no profile any more", async () => {
			await rounds("captive_portal", 3);
			const { config: _profile, ...bare } = getModem(2) as Modem;
			setModem(2, bare);
			await runDeadBearerRecovery();
			expect(lost()).toBe(false);
		});

		test("no reconnect and no ModemManager restart follows from it, also under a check", async () => {
			others = [eth()];
			requests.set(KEY, "network-type");
			for (let poll = 0; poll < 240; poll++) {
				await rounds("captive_portal", 3);
				others = [eth()];
				await runDeadBearerRecovery();
			}
			expect(now).toBe(3_600_000);
			expect(calls).toEqual([]);
			expect(runningDataPathCheck(KEY)).toBeUndefined();
		});

		test("an ordinary good path is never read for it", async () => {
			await rounds("success", 20);
			await rounds("failure", 2);
			await rounds("success", 20);
			await runDeadBearerRecovery();
			expect(lost()).toBeUndefined();
			expect(ownerReads).toBe(0);
			expect(broadcasts).toEqual([]);
		});

		test("an ordinary dead path keeps its own reason, and its reconnect", async () => {
			await rounds("success", 5);
			await rounds("failure", 3);
			expect(lost()).toBe(true);
			for (let poll = 0; poll < 8; poll++) {
				await rounds("failure", 3);
				others = [eth()];
				await runDeadBearerRecovery();
			}
			expect(lost()).toBe(true);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
			await rounds("success", 5);
			expect(lost()).toBe(false);
		});
	});

	test("a neighbour that only reaches its carrier's page is no other uplink", async () => {
		others = [
			record(
				{
					iface: "wwan1",
					state: "degraded",
					reason: "captive_portal",
					weight: 25,
				},
				wall,
			),
		];
		health = dead();
		expect(await pollUntil(DEAD_BEARER_ALONE_HOLD_MS + 15_000)).toEqual([
			DEAD_BEARER_ALONE_HOLD_MS + 15_000,
		]);
	});

	test("a hand-entered APN that never passed a probe is never reconnected", async () => {
		others = [eth()];
		health = dead();
		autoconnect = "yes";
		expect(await pollUntil(3_600_000)).toEqual([]);
		autoconnect = "no";
		grant = false;
		expect(await pollUntil(7_200_000)).toEqual([]);
	});

	test("a dead automatic profile that NetworkManager keeps up is reconnected", async () => {
		others = [eth()];
		health = dead();
		autoconnect = "yes";
		grant = false;
		const row = modem();
		if (row.config) row.config.autoconfig = true;
		setModem(2, row);
		expect(await pollUntil(120_000)).toEqual([75_000]);
		expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
	});

	test("a hand-entered APN that worked before is reconnected when its bearer goes dead", async () => {
		others = [eth()];
		autoconnect = "yes";
		health = record({ state: "up" }, wall);
		await pollUntil(120_000);
		health = dead();
		expect(await pollUntil(240_000)).toEqual([195_000]);
		expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
	});

	test("an answer on one profile says nothing about the next one on that port", async () => {
		others = [eth()];
		autoconnect = "yes";
		health = record({ state: "up" }, wall);
		await pollUntil(120_000);
		const row = modem();
		if (row.config) row.config.conn = "0b9c6d3e-2f41-4a7b-9c55-6e1d2a3b4c5d";
		setModem(2, row);
		health = dead();
		expect(await pollUntil(3_600_000)).toEqual([]);
	});

	for (const [changed, value] of [
		["apn", "synthetic.example"],
		["password", "synthetic.example"],
		["network", "00101"],
		["roaming", true],
	] as const) {
		test(`an answer says nothing about a new ${changed} saved on the same profile`, async () => {
			others = [eth()];
			autoconnect = "yes";
			health = record({ state: "up" }, wall);
			await pollUntil(120_000);
			const row = modem();
			if (row.config) row.config = { ...row.config, [changed]: value };
			setModem(2, row);
			// Health still holds the old bearer's last answer for a moment.
			await pollUntil(135_000);
			health = dead();
			expect(await pollUntil(1_200_000)).toEqual([]);
			// Once the new settings have answered, a dead bearer is reconnected.
			activation = 2;
			health = record({ state: "up" }, wall);
			await pollUntil(now + 120_000);
			health = dead();
			expect(await pollUntil(now + 240_000)).not.toEqual([]);
		});
	}

	test("a link that read up only under a stream has not answered a probe", async () => {
		others = [eth()];
		autoconnect = "yes";
		streaming = true;
		carrying = { wwan0: "carrying" };
		health = record({ state: "up" }, wall);
		await pollUntil(600_000);
		// The record the stream leaves behind is still the one health holds.
		streaming = false;
		await pollUntil(now + 15_000);
		health = dead();
		expect(await pollUntil(now + 3_600_000)).toEqual([]);
	});

	describe("a hand-entered APN on a box that has streamed since it started", () => {
		/** Streams from the first poll on, so no idle probe ever answers. */
		async function carriesFromTheStart(): Promise<void> {
			others = [eth()];
			autoconnect = "yes";
			streaming = true;
			carrying = { wwan0: "carrying" };
			health = record({ state: "up" }, wall);
			await pollUntil(120_000);
		}

		test("is reconnected during the stream once it carries nothing", async () => {
			await carriesFromTheStart();
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(240_000)).toEqual([195_000]);
			expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
		});

		test("is left alone while the sender's evidence is missing", async () => {
			await carriesFromTheStart();
			carrying = {};
			health = dead();
			expect(await pollUntil(3_600_000)).toEqual([]);
		});

		test("is tried again with growing gaps, and ModemManager is never restarted", async () => {
			await carriesFromTheStart();
			carrying = { wwan0: "not_carrying" };
			health = dead();
			requests.set(KEY, "network-type");
			const at = await pollUntil(120_000 + 3_600_000);
			const gaps = at.slice(1).map((time, i) => time - (at[i] ?? 0));
			expect(gaps.slice(0, 5)).toEqual([
				75_000, 120_000, 240_000, 480_000, 900_000,
			]);
			for (const gap of gaps.slice(5)) expect(gap).toBe(900_000);
			expect(calls).not.toContain("restart ModemManager");
		});

		test("waits for the longer hold when it is the only link", async () => {
			await carriesFromTheStart();
			others = [];
			carrying = { wwan0: "not_carrying" };
			health = dead();
			const [first] = await pollUntil(600_000);
			expect(first).toBe(135_000 + DEAD_BEARER_ALONE_HOLD_MS);
		});

		test("is left alone after the stream, and in the next one until it has carried there", async () => {
			let cycle = 1;
			setDeadBearerDepsForTest({ ...deps(), streamCycle: () => cycle });
			await carriesFromTheStart();
			streaming = false;
			health = dead();
			expect(await pollUntil(now + 3_600_000)).toEqual([]);

			cycle = 2;
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			expect(await pollUntil(now + 3_600_000)).toEqual([]);

			carrying = { wwan0: "carrying" };
			await pollUntil(now + 60_000);
			carrying = { wwan0: "not_carrying" };
			expect(await pollUntil(now + 120_000)).toHaveLength(1);
		});

		async function silentBeforeStop() {
			await carriesFromTheStart();
			carrying = { wwan0: "not_carrying" };
			health = dead();
			await pollUntil(150_000);
			streaming = false;
		}

		test("an unreadable activation defers the reconnect until the same one is seen", async () => {
			await silentBeforeStop();
			activation = undefined;
			expect(await pollUntil(300_000)).toEqual([]);
			activation = 1;
			expect(await pollUntil(600_000)).toHaveLength(1);
		});

		test("checks the activation again under the lease before disconnecting", async () => {
			setDeadBearerDepsForTest({
				...deps(),
				mutate: (key, run) => {
					activation = 2;
					return withBackgroundModemLease(key, run);
				},
			});
			await silentBeforeStop();
			expect(await pollUntil(600_000)).toEqual([]);
			expect(activation).toBe(2);
		});

		test("a refused disconnect still spends the one reconnect after the stream", async () => {
			await silentBeforeStop();
			afterDown = { state: "100", connection: UUID };
			expect(await pollUntil(900_000)).toHaveLength(1);
			expect(calls).toEqual([`down ${UUID}`]);
		});

		test("a carrier page before Stop does not prove that the modem went silent", async () => {
			await carriesFromTheStart();
			carrying = { wwan0: "not_carrying" };
			const probes = { failures: 0, successes: 0, pages: 3 };
			health = record(
				{ state: "degraded", reason: "captive_portal", probes },
				wall,
			);
			await runDeadBearerRecovery();
			streaming = false;
			health = dead();
			expect(await pollUntil(600_000)).toEqual([]);
		});

		test("a lost stream with another uplink up does not implicate the modem", async () => {
			await carriesFromTheStart();
			streaming = false;
			health = dead();
			streamLost = true;
			expect(await pollUntil(600_000)).toEqual([]);
		});

		test("is reconnected once after the stream when it went silent under it", async () => {
			await carriesFromTheStart();
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(150_000)).toEqual([]);
			streaming = false;
			// Its new connection has carried nothing, and is left alone.
			expect(await pollUntil(now + 3_600_000)).toEqual([195_000]);
		});

		test("is reconnected once when the stream was lost with it, also after a Stop", async () => {
			await carriesFromTheStart();
			others = [];
			health = dead();
			streaming = false;
			streamLost = true;
			expect(await pollUntil(150_000)).toEqual([]);
			streamLost = false;
			expect(await pollUntil(now + 3_600_000)).toEqual([
				150_000 + DEAD_BEARER_ALONE_HOLD_MS,
			]);
		});

		test.each<[string, () => void]>([
			[
				"while the stream was being stopped",
				() => {
					stopping = true;
				},
			],
			[
				"as a spare whose probes went through",
				() => {
					health = record({ state: "up" }, wall);
				},
			],
			[
				"when a restart failed on the box",
				() => {
					streaming = false;
					others = [];
					streamLost = false;
				},
			],
			[
				"when no camera sent to the box",
				() => {
					streaming = false;
					streamLost = false;
				},
			],
			[
				"when a Start after the stream failed",
				() => {
					streaming = false;
					streamLost = false;
				},
			],
		])(
			"is left alone after the stream when it was silent only %s",
			async (_name, silence) => {
				await carriesFromTheStart();
				carrying = { wwan0: "not_carrying" };
				// The network answers no probe.
				health = dead();
				silence();
				await pollUntil(150_000);
				streaming = false;
				streamLost = false;
				health = dead();
				expect(await pollUntil(now + 3_600_000)).toEqual([]);
			},
		);

		test("is left alone after the stream when it carried again before the end", async () => {
			await carriesFromTheStart();
			carrying = { wwan0: "not_carrying" };
			health = dead();
			await pollUntil(135_000);
			carrying = { wwan0: "carrying" };
			await pollUntil(150_000);
			streaming = false;
			expect(await pollUntil(now + 3_600_000)).toEqual([]);
		});

		test("is left alone after a new APN was saved, until that one has carried", async () => {
			await carriesFromTheStart();
			const row = modem();
			if (row.config) row.config.apn = "synthetic.example";
			setModem(2, row);
			// The old bearer may still carry for a moment.
			await pollUntil(135_000);
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(3_600_000)).toEqual([]);
			activation = 2;
			carrying = { wwan0: "carrying" };
			await pollUntil(now + 60_000);
			carrying = { wwan0: "not_carrying" };
			expect(await pollUntil(now + 120_000)).toHaveLength(1);
		});

		test("is left alone when the bearer that carried was still on the APN before", async () => {
			await carriesFromTheStart();
			const row = modem();
			if (row.config) row.config.apn = "synthetic.example";
			setModem(2, row);
			// Saved, but not dialled again: the old bearer carries on.
			await pollUntil(now + 600_000);
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 3_600_000)).toEqual([]);
		});

		test("is left alone when another profile had the interface while it carried", async () => {
			activation = undefined;
			await carriesFromTheStart();
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 3_600_000)).toEqual([]);
		});

		test("is left alone when another profile carried between two looks at this one", async () => {
			others = [eth()];
			autoconnect = "yes";
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			health = record({ state: "up" }, wall);
			await pollUntil(45_000);
			// Back on a new activation, with the other profile's evidence left over.
			activation = 2;
			carrying = { wwan0: "carrying" };
			await pollUntil(60_000);
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 3_600_000)).toEqual([]);
		});

		test("is still reconnected when its connection was made anew since it carried", async () => {
			await carriesFromTheStart();
			activation = 2;
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 240_000)).not.toEqual([]);
		});

		test("is left alone when another modem carried on that port", async () => {
			identityTag = "first";
			await carriesFromTheStart();
			identityTag = "second";
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 3_600_000)).toEqual([]);
		});

		test("is left alone when a modem that cannot be named registered anew on that port", async () => {
			await carriesFromTheStart();
			removeModem(2);
			setModem(2, modem());
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 3_600_000)).toEqual([]);
		});

		test("is reconnected when the same modem has registered anew and names itself again", async () => {
			identityTag = "first";
			await carriesFromTheStart();
			removeModem(2);
			setModem(2, modem());
			identityTag = undefined;
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 120_000)).toEqual([]);
			identityTag = "first";
			expect(await pollUntil(now + 120_000)).toHaveLength(1);
		});

		test("is left alone when it came up between two polls and only the last sign of the bearer before it was seen", async () => {
			activation = undefined;
			await carriesFromTheStart();
			// One poll was skipped: up for the first time now, on a leftover.
			activation = 1;
			now += DATA_CHECK_SETTLE_MS + 15_000;
			wall += DATA_CHECK_SETTLE_MS + 15_000;
			await runDeadBearerRecovery();
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 3_600_000)).toEqual([]);
		});

		test("is reconnected when it carried for a modem that cannot be named and took the port of one that can", async () => {
			identityTag = "first";
			await carriesFromTheStart();
			removeModem(2);
			identityTag = undefined;
			const row = modem();
			if (row.config) row.config.apn = "synthetic.example";
			setModem(2, row);
			activation = 2;
			await pollUntil(now + 180_000);
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 120_000)).toHaveLength(1);
		});

		test("still counts as proven right after another dial of the same settings", async () => {
			await carriesFromTheStart();
			activation = 2;
			carrying = { wwan0: "not_carrying" };
			health = dead();
			expect(await pollUntil(now + 120_000)).toHaveLength(1);
		});
	});

	test("an answer the stream left behind does not count when the stream ended just before an idle look", async () => {
		others = [eth()];
		autoconnect = "yes";
		streaming = true;
		carrying = { wwan0: "carrying" };
		health = record({ state: "up" }, wall);
		await pollUntil(300_000);
		streaming = false;
		// One look DATA_CHECK_SETTLE_MS after the last streaming one: the stream
		// may have run until just before it.
		now += DATA_CHECK_SETTLE_MS;
		wall += DATA_CHECK_SETTLE_MS;
		health = record({ state: "up" }, wall);
		others = [eth()];
		await runDeadBearerRecovery();
		health = dead();
		expect(await pollUntil(now + 3_600_000)).toEqual([]);
	});

	test("a network-type write during a stream does not hold back the reconnect of a profile that worked before", async () => {
		others = [eth()];
		autoconnect = "yes";
		health = record({ state: "up" }, wall);
		await pollUntil(120_000);
		streaming = true;
		carrying = { wwan0: "not_carrying" };
		health = dead();
		requests.set(KEY, "network-type");
		expect(await pollUntil(240_000)).toEqual([195_000]);
		expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
		// The check itself is still open: its own steps wait for the stream's end.
		expect(runningDataPathCheck(KEY)).toBeDefined();
	});

	test("a hand-entered APN NetworkManager does not keep up is left alone, also after it worked", async () => {
		others = [eth()];
		grant = false;
		health = record({ state: "up" }, wall);
		await pollUntil(120_000);
		health = dead();
		expect(await pollUntil(3_600_000)).toEqual([]);
	});

	test("a profile NetworkManager keeps up is left alone while it carries the stream", async () => {
		others = [eth()];
		autoconnect = "yes";
		health = record({ state: "up" }, wall);
		await pollUntil(120_000);
		health = dead();
		streaming = true;
		carrying = { wwan0: "carrying" };
		expect(await pollUntil(3_600_000)).toEqual([]);
		carrying = { wwan0: "not_carrying" };
		expect(await pollUntil(now + 120_000)).toHaveLength(1);
	});

	test("a profile NetworkManager keeps up is owed a dial once it is taken down, a prepared one is not", async () => {
		others = [eth()];
		autoconnect = "yes";
		health = record({ state: "up" }, wall);
		await pollUntil(120_000);
		health = dead();
		// The device never settles, so no `up` follows the `down`.
		afterDown = { state: "110", connection: UUID };
		await pollUntil(240_000);
		expect(calls).toEqual([`down ${UUID}`]);
		expect(owed).toEqual([`${KEY} ${UUID}`]);

		owed = [];
		calls = [];
		autoconnect = "no";
		device = { state: "100", connection: UUID };
		await pollUntil(now + 600_000);
		expect(calls.length).toBeGreaterThan(0);
		expect(owed).toEqual([]);
	});

	test("a failed up raises the data-call warning once and is returned for broadcast", async () => {
		others = [eth()];
		health = dead();
		connectResult = false;
		now = 60_000;
		wall += 60_000;
		health = dead();
		others = [eth()];
		expect(await runDeadBearerRecovery()).toEqual([]);
		now = 120_000;
		wall += 60_000;
		health = dead();
		others = [eth()];
		expect(await runDeadBearerRecovery()).toEqual([2]);
		expect(getModem(2)?.data_connection_failed).toBe(true);
		now = 400_000;
		wall += 280_000;
		health = dead();
		others = [eth()];
		expect(await runDeadBearerRecovery()).toEqual([]);
	});

	test("a healthy link never reads the owners or reconnects", async () => {
		health = record({ state: "up" }, wall);
		await pollUntil(600_000);
		expect(ownerReads).toBe(0);
		expect(calls).toEqual([]);
	});

	test("no reconnect within a minute of a redial of the same modem", async () => {
		others = [eth()];
		health = dead();
		dials.set(KEY, 60_000);
		const at = await pollUntil(150_000);
		expect(at).toEqual([120_000]);
	});

	for (const guard of [
		"inhibit",
		"scanning",
		"skip",
		"held lease",
		"stream launch",
		"forwarding",
	] as const) {
		test(`a dead bearer under ${guard} is left alone`, async () => {
			others = [eth()];
			health = dead();
			const row = { ...modem() };
			if (guard === "inhibit") row.inhibit = true;
			if (guard === "scanning") row.is_scanning = true;
			setModem(2, row);
			const lease =
				guard === "held lease" ? tryAcquireModemMutation(KEY) : undefined;
			const launch =
				guard === "stream launch"
					? tryAcquireLifecycle("streaming")
					: undefined;
			if (guard === "forwarding") setForwardActive(true);
			while (now < 600_000) {
				now += 15_000;
				wall += 15_000;
				health = dead();
				others = [eth()];
				await runDeadBearerRecovery(guard === "skip" ? [2] : []);
			}
			if (lease?.admitted) lease.lease.release();
			if (launch?.admitted) launch.lease.release();
			setForwardActive(false);
			expect(calls).toEqual([]);
		});
	}

	test("a bearer that dropped while the lease was being taken is not touched", async () => {
		others = [eth()];
		health = dead();
		let reads = 0;
		setDeadBearerDepsForTest({
			...deps(),
			nmState: async () => {
				reads++;
				// Reads before the reconnect is due say connected; the read under
				// the lease says the bearer has dropped in the meantime.
				return now >= 75_000 && reads % 2 === 0 ? "30" : "100";
			},
		});
		await pollUntil(90_000);
		expect(calls).toEqual([]);
	});

	for (const change of [
		"carrying",
		"unknown",
		"new slot at the same name",
		"healthy path",
	] as const) {
		test(`a final owner read cannot send down after the path becomes ${change}`, async () => {
			health = dead();
			streaming = true;
			carrying = { wwan0: "not_carrying" };
			let key = KEY;
			let reads = 0;
			setDeadBearerDepsForTest({
				...deps(),
				stableKey: () => key,
				mmState: async () => {
					// The second read in the due poll holds the real background key.
					if (now === DEAD_BEARER_ALONE_HOLD_MS && ++reads === 2) {
						if (change === "new slot at the same name") key = `${KEY}.2`;
						else if (change === "healthy path")
							health = record({ state: "up" }, wall);
						else carrying = { wwan0: change };
					}
					return "connected";
				},
			});
			await runDeadBearerRecovery();
			now = DEAD_BEARER_ALONE_HOLD_MS;
			wall += now;
			health = dead();
			await runDeadBearerRecovery();
			expect(reads).toBe(2);
			expect(calls).toEqual([]);
			expect(dials.size).toBe(0);
		});
	}

	test("overlapping polls reconnect once", async () => {
		others = [eth()];
		health = dead();
		await pollUntil(60_000);
		now = 75_000;
		wall += 15_000;
		health = dead();
		others = [eth()];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		onDisconnect = async () => {
			started.resolve();
			await release.promise;
		};
		const first = runDeadBearerRecovery();
		await started.promise;
		await Promise.all([runDeadBearerRecovery(), runDeadBearerRecovery()]);
		release.resolve();
		await first;
		expect(calls).toEqual([`down ${UUID}`, `up ${UUID} 45`]);
	});
});

describe("restartModemManagerUnderGate", () => {
	const allowed = (): DisruptiveActionDecision => ({ allowed: true });
	beforeEach(resetDisruptiveActionReservationForTest);
	afterEach(resetDisruptiveActionReservationForTest);

	test("a gate that refuses means no last look and no command", async () => {
		const seen: string[] = [];
		const result = await restartModemManagerUnderGate(
			() => {
				seen.push("begin");
				return true;
			},
			() => ({ allowed: false, reason: "streaming" }),
			async () => {
				seen.push("restart");
			},
		);
		expect(result).toBe("refused");
		expect(seen).toEqual([]);
		expect(isDisruptiveActionPending()).toBe(false);
	});

	test("the last look and the command run in one step, under the reservation", async () => {
		const seen: string[] = [];
		const sent = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const running = restartModemManagerUnderGate(
			() => {
				seen.push(`begin ${isDisruptiveActionPending()}`);
				// Anything that could run between the look and the command.
				queueMicrotask(() => seen.push("later"));
				return true;
			},
			allowed,
			() => {
				seen.push(`restart ${isDisruptiveActionPending()}`);
				sent.resolve();
				return done.promise;
			},
		);
		await sent.promise;
		await Promise.resolve();
		expect(seen).toEqual(["begin true", "restart true", "later"]);
		// Nothing else disruptive, and no Stream Start, gets in meanwhile.
		expect(reserveDisruptiveAction({ allowed: true }, "service").allowed).toBe(
			false,
		);
		done.resolve();
		expect(await running).toBe("restarted");
		expect(isDisruptiveActionPending()).toBe(false);
	});

	test("a last look that says no sends nothing and frees the reservation at once", async () => {
		const seen: string[] = [];
		const result = await restartModemManagerUnderGate(
			() => false,
			allowed,
			async () => {
				seen.push("restart");
			},
		);
		expect(result).toBe("refused");
		expect(seen).toEqual([]);
		expect(isDisruptiveActionPending()).toBe(false);
	});

	test("a command that fails is a failed step, not a refusal", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		try {
			const result = await restartModemManagerUnderGate(
				() => true,
				allowed,
				async () => {
					throw Object.assign(new Error("exit 1"), { code: 1 });
				},
			);
			expect(result).toBe("failed");
			expect(warn.mock.calls.map(([message]) => message)).toEqual([
				"ModemManager restart failed",
			]);
			expect(isDisruptiveActionPending()).toBe(false);
		} finally {
			warn.mockRestore();
		}
	});
});
