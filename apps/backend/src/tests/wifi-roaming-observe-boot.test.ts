import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { runtimeConfigSchema } from "../helpers/config-schemas.ts";
import {
	handleTerminationSignal,
	resetShutdownForTest,
} from "../helpers/shutdown.ts";
import * as mark from "../modules/network/roaming-move-mark.ts";
import {
	configureWifiRoaming,
	initWifiRoaming,
	stopWifiRoaming,
	turnOffWifiRoaming,
	wifiRoamingRunning,
} from "../modules/network/wifi-roaming/runtime.ts";
import * as senderPort from "../modules/network/wifi-roaming/sender-port.ts";
import * as stallWatch from "../modules/network/wifi-roaming/stall-watch.ts";
import * as wiring from "../modules/network/wifi-roaming/steer-wiring.ts";
import * as supplicant from "../modules/network/wifi-supplicant-state.ts";
import {
	isStreamReconcileHoldReleased,
	setStreamReconcileHoldReleasedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";
import { wifiMutationSnapshot } from "../modules/wifi/wifi-mutation-tokens.ts";
import { createTurnOffWifiRoamingProcedure } from "../rpc/procedures/wifi-roaming.procedure.ts";

const SRC = join(import.meta.dir, "..");
/** Source without comments. */
const code = (path: string) =>
	readFileSync(path, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

afterEach(() => resetShutdownForTest());

/** Nothing here reads or writes the host's own /run. */
let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "roaming-boot-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the roaming config", () => {
	const roaming = runtimeConfigSchema.shape.wifi_roaming;

	test("off, observe, steer and rescue are the only levels; nudge is not offered", () => {
		expect(roaming.safeParse({ level: "observe" }).success).toBe(true);
		expect(roaming.safeParse({ level: "steer" }).success).toBe(true);
		expect(roaming.safeParse({ level: "rescue" }).success).toBe(true);
		expect(
			roaming.safeParse({ level: "rescue", steer_move_path: "in-bond" })
				.success,
		).toBe(true);
		for (const path of ["in-bond", "mark-first", "auto"])
			expect(
				roaming.safeParse({ level: "steer", steer_move_path: path }).success,
			).toBe(true);
		expect(
			roaming.safeParse({ level: "steer", steer_move_path: "any" }).success,
		).toBe(false);
		expect(roaming.safeParse({ level: "off" }).success).toBe(true);
		expect(roaming.safeParse({ level: "nudge" }).success).toBe(false);
		expect(roaming.safeParse({}).success).toBe(false);
		expect(roaming.safeParse(undefined).success).toBe(true);
	});

	test("exclude lists permanent MACs", () => {
		expect(
			roaming.safeParse({ level: "observe", exclude: ["02:00:00:00:00:0A"] })
				.success,
		).toBe(true);
		expect(
			roaming.safeParse({ level: "observe", exclude: ["wlan1"] }).success,
		).toBe(false);
	});

	test("a config without the key parses and keeps no roaming key", () => {
		const parsed = runtimeConfigSchema.parse({});
		expect("wifi_roaming" in parsed).toBe(false);
	});
});

describe("boot and shutdown", () => {
	test("off, and observe next to the two-radio coordinator, start no timer and touch nothing", async () => {
		const timers = spyOn(globalThis, "setInterval");
		try {
			await initWifiRoaming(undefined, false, dir);
			await initWifiRoaming({ level: "off" }, false, dir);
			await initWifiRoaming({ level: "observe" }, true, dir);
			await initWifiRoaming({ level: "steer" }, true, dir);
			await initWifiRoaming({ level: "rescue" }, true, dir);
			expect(timers).not.toHaveBeenCalled();
			// No runtime was built: no sender port, no radio port, no file writer.
			expect(wifiRoamingRunning()).toBe(false);
			// Nothing started, so stopping has nothing to wait for.
			await stopWifiRoaming();
		} finally {
			timers.mockRestore();
		}
	});

	test("by default, off, observe and beside the two-radio coordinator, nothing that moves a radio is built", async () => {
		const runtime = code(
			join(SRC, "modules/network/wifi-roaming/runtime.ts"),
		).replace(/\s+/g, " ");
		// Built in one place, and only at the level.
		expect(runtime.match(/\bcreateSteering\(/g)).toHaveLength(1);
		expect(runtime).toContain("const steer = moving ? createSteering(");
		expect(runtime).toContain(
			'const moving = config?.level === "steer" || config?.level === "rescue";',
		);
		// The stall watch only beside steering, at the rescue level.
		expect(runtime.match(/\bnew StallWatch\(/g)).toHaveLength(1);
		expect(runtime).toContain(
			'if (steer !== undefined && level === "rescue") stall = new StallWatch(',
		);
		// The sender's replies go nowhere else below it.
		expect(runtime).toContain(
			"...(moving ? { reply: (stats) => steer?.reply(stats) } : {}),",
		);
		expect(runtime).toContain("journal: (line) => runtime.note(line),");
		// The sweep is built in one place, behind the owned file.
		expect(runtime.match(/\bcreateLeftoverSweep\(/g)).toHaveLength(1);
		expect(runtime).toContain(
			"if (sweep !== null || !(await leftoversOnFile(dir))) return;",
		);
		expect(runtime.match(/\bdefaultSteerIo\b/g)).toHaveLength(3);

		// And the real start at those levels, with no owned file, opens no bus,
		// sets no mark and hears no Wi-Fi client.
		const steer = await import(
			"../modules/network/wifi-roaming/steer-wiring.ts"
		);
		expect(await steer.leftoversOnFile(dir)).toBe(false);
		const connects = spyOn(Bun, "connect");
		const marks = spyOn(mark, "setRoamingMoveMark");
		const feeds = spyOn(supplicant.WifiSupplicantStateFeed.prototype, "start");
		try {
			for (const [config, twoRadio] of [
				[undefined, false],
				[{ level: "off" }, false],
				[{ level: "observe" }, true],
				[{ level: "steer" }, true],
				[{ level: "observe" }, false],
			] as const) {
				await initWifiRoaming(config, twoRadio, dir);
				await stopWifiRoaming();
			}
			expect(connects).not.toHaveBeenCalled();
			expect(marks).not.toHaveBeenCalled();
			expect(feeds).not.toHaveBeenCalled();
		} finally {
			connects.mockRestore();
			marks.mockRestore();
			feeds.mockRestore();
		}
	});

	describe("what the start hands on, with everything that touches a radio replaced", () => {
		let spies: { mockRestore(): void }[] = [];
		let onFile = false;
		let built: Parameters<typeof wiring.createSteering>[1][] = [];
		let sweeps: { done: () => void; stopped: number }[] = [];
		let replies: unknown[] = [];
		let polls = 0;
		let stops: string[] = [];
		let off = Promise.withResolvers<void>();
		const stats = {} as never;

		beforeEach(() => {
			onFile = false;
			built = [];
			sweeps = [];
			replies = [];
			polls = 0;
			stops = [];
			off = Promise.withResolvers<void>();
			let deliver: ((s: never) => void) | undefined;
			spies = [
				spyOn(wiring, "leftoversOnFile").mockImplementation(async () => onFile),
				spyOn(wiring, "createSteering").mockImplementation((_io, options) => {
					built.push(options);
					return {
						round: () => undefined,
						reply: (s: unknown) => replies.push(s),
						status: () => ({}),
						stalled: () => undefined,
						hold: async (radio: string, ifname: string) =>
							`held ${radio} ${ifname}`,
						stop: async (why: string) => {
							stops.push(why);
							if (why === "flag-off") await off.promise;
						},
					} as never;
				}),
				spyOn(wiring, "createLeftoverSweep").mockImplementation(() => {
					const done = Promise.withResolvers<never>();
					const s = {
						done: () => done.resolve({ leftover: [] } as never),
						stopped: 0,
					};
					sweeps.push(s);
					return {
						done: done.promise,
						stop: async () => {
							s.stopped += 1;
						},
					} as never;
				}),
				spyOn(senderPort, "createSenderPort").mockImplementation((deps) => {
					deliver = deps.reply as never;
					return {
						poll: async () => {
							polls += 1;
							deliver?.(stats);
						},
						close: async () => undefined,
					} as never;
				}),
			];
		});
		afterEach(async () => {
			await stopWifiRoaming();
			for (const s of sweeps) s.done();
			await Bun.sleep(0);
			for (const s of spies) s.mockRestore();
		});
		const start = (config: Parameters<typeof initWifiRoaming>[0]) =>
			initWifiRoaming(config, false, dir);
		/** The nth sweep built, once it is. */
		const nextSweep = async (n: number) => {
			for (let i = 0; i < 200; i++) {
				const s = sweeps[n - 1];
				if (s !== undefined) return s;
				await Bun.sleep(5);
			}
			throw new Error("no sweep");
		};
		const tokens = () =>
			wifiMutationSnapshot().outstanding.filter(
				(t) => t.source === "roaming-off",
			).length;

		test("steer: the stream, the move path, the sender's replies, the journal", async () => {
			const session = { state: "idle", generation: 7 } as never;
			configureWifiRoaming({ stream: () => session });
			await start({ level: "steer", steer_move_path: "mark-first" });
			const [options] = built;
			if (options === undefined) throw new Error("not built");
			expect(options.movePath).toBe("mark-first");
			expect(options.stream()).toBe(session);
			await options.poll();
			expect(polls).toBe(1);
			expect(replies).toEqual([stats]);
			// It reaches the journal, not a runtime that is not there.
			expect(() => options.journal({ event: "x" })).not.toThrow();
			await stopWifiRoaming();
			await start({ level: "steer" });
			expect(built[1]?.movePath).toBe("auto");
			configureWifiRoaming({ stream: () => undefined as never });
		});

		test("rescue: steering in rescue mode, and a stall watch that asks it and is asked back", async () => {
			const seen: {
				deps: Parameters<typeof stallWatch.defaultStallWatchDeps> | null;
			} = { deps: null };
			const real = stallWatch.defaultStallWatchDeps;
			const deps = spyOn(
				stallWatch,
				"defaultStallWatchDeps",
			).mockImplementation((...a) => {
				seen.deps = a;
				return real(...a);
			});
			const intervals = spyOn(globalThis, "setInterval");
			try {
				let session = { state: "streaming", generation: 3 } as never;
				configureWifiRoaming({ stream: () => session });
				onFile = true;
				await start({ level: "rescue" });
				// Rescue takes off what an earlier start left itself.
				expect(sweeps).toHaveLength(0);
				const [options] = built;
				const watchDeps = seen.deps;
				if (options === undefined || watchDeps === null)
					throw new Error("not built");
				expect(options.mode).toBe("rescue");
				expect(options.movePath).toBe("auto");
				const [stream, hold] = watchDeps;
				expect(stream()).toEqual({ on: true, generation: 3 });
				session = { state: "idle", generation: 4 } as never;
				expect(stream()).toEqual({ on: false, generation: 4 });
				session = undefined as never;
				expect(stream()).toEqual({ on: false, generation: 0 });
				expect(await hold("r", "wlan0")).toBe("held r wlan0");
				// A fire the watch does not know is not current.
				expect(
					options.stallCurrent?.({
						radio: "r",
						ifname: "wlan0",
						origin: "aa:00:00:00:00:01",
						path: "mintx",
						stalledMs: 400,
						inactiveMs: 400,
						txDuring: 5,
						at: 1,
						generation: 3,
					}),
				).toBe(false);
				expect(intervals.mock.calls.map(([, ms]) => ms)).toContain(
					stallWatch.STALL_TICK_MS,
				);
				await stopWifiRoaming();
				// Steer runs no stall watch: its pair rules keep their partner checks.
				intervals.mockClear();
				await start({ level: "steer" });
				expect(built[1]?.mode).toBe("steer");
				expect(deps).toHaveBeenCalledTimes(1);
				expect(intervals.mock.calls.map(([, ms]) => ms)).not.toContain(
					stallWatch.STALL_TICK_MS,
				);
			} finally {
				deps.mockRestore();
				intervals.mockRestore();
				configureWifiRoaming({ stream: () => undefined as never });
			}
		});

		test("switched off through its command, once; the shutdown still stops it", async () => {
			const config: { wifi_roaming?: { level: "off" | "steer" } } = {
				wifi_roaming: { level: "steer" },
			};
			const saved: string[] = [];
			const procedure = createTurnOffWifiRoamingProcedure({
				settings: async () => ({
					getConfig: () => config,
					saveConfig: () => {
						saved.push(JSON.stringify(config));
					},
				}),
				turnOff: turnOffWifiRoaming,
			});
			const command = () =>
				call(procedure, undefined, {
					context: {
						isAuthenticated: () => true,
						markActive: () => undefined,
					} as never,
				});
			await start({ level: "steer" });
			// It answers at once, with the radios still busy.
			expect(await command()).toEqual({ success: true });
			expect(config.wifi_roaming?.level).toBe("off");
			expect(stops).toEqual(["flag-off"]);
			expect(wifiRoamingRunning()).toBe(true);
			await command();
			void turnOffWifiRoaming();
			await Bun.sleep(0);
			expect(stops).toEqual(["flag-off"]);
			expect(saved).toHaveLength(1);
			await stopWifiRoaming();
			expect(stops).toEqual(["flag-off", "stop"]);
			expect(wifiRoamingRunning()).toBe(false);
			off.resolve();
		});

		test("switched off and done, nothing runs any more", async () => {
			await start({ level: "steer" });
			const done = turnOffWifiRoaming();
			off.resolve();
			await done;
			expect(wifiRoamingRunning()).toBe(false);
			expect(stops).toEqual(["flag-off", "stop"]);
			// Nothing runs: nothing to switch off.
			await turnOffWifiRoaming();
			expect(stops).toHaveLength(2);
		});

		test("switched off before boot has asked the engine, what an earlier start left is swept after", async () => {
			const held = isStreamReconcileHoldReleased();
			try {
				onFile = true;
				for (const released of [true, false]) {
					setStreamReconcileHoldReleasedForTest(released);
					off = Promise.withResolvers<void>();
					await start({ level: "steer" });
					const done = turnOffWifiRoaming();
					off.resolve();
					if (!released) (await nextSweep(1)).done();
					await done;
					expect(wifiRoamingRunning()).toBe(false);
				}
				// A steering that has run takes its own off: only the early one.
				expect(sweeps).toHaveLength(1);
				expect(stops).toEqual(["flag-off", "stop", "flag-off", "stop"]);
			} finally {
				setStreamReconcileHoldReleasedForTest(held);
			}
		});

		test("a switch-off while the start still reads the file waits for its sweep", async () => {
			onFile = true;
			const starting = initWifiRoaming({ level: "steer" }, true, dir);
			let over = false;
			const done = turnOffWifiRoaming().then(() => {
				over = true;
			});
			await starting;
			const running = await nextSweep(1);
			await Bun.sleep(5);
			expect([sweeps.length, over]).toEqual([1, false]);
			running.done();
			await done;
		});

		test("switched off while the start reads what is left: the observer does not start", async () => {
			const read = Promise.withResolvers<boolean>();
			spies.push(
				spyOn(wiring, "leftoversOnFile").mockImplementation(() => read.promise),
			);
			const starting = start({ level: "observe" });
			const done = turnOffWifiRoaming();
			read.resolve(true);
			await starting;
			expect(wifiRoamingRunning()).toBe(false);
			// What was left still comes off, and the switch-off waits for that.
			(await nextSweep(1)).done();
			await done;
			expect(wifiRoamingRunning()).toBe(false);
			// A switch-off that is over does not stop a later start.
			onFile = false;
			spies.pop()?.mockRestore();
			await start({ level: "observe" });
			expect(wifiRoamingRunning()).toBe(true);
		});

		test.each(["steer", "rescue"] as const)(
			"%s runs before its start waits for anything, so a switch-off finds it",
			async (level) => {
				const starting = start({ level });
				expect(wifiRoamingRunning()).toBe(true);
				const done = turnOffWifiRoaming();
				off.resolve();
				await starting;
				if (!isStreamReconcileHoldReleased()) sweeps[0]?.done();
				await done;
				expect(stops[0]).toBe("flag-off");
				expect(wifiRoamingRunning()).toBe(false);
			},
		);

		for (const [name, config, twoRadio, released] of [
			["steer before boot has asked the engine", "steer", false, false],
			[
				"observe, with the sweep of its start still running",
				"observe",
				false,
				true,
			],
			["nothing but the sweep of the start runs", "steer", true, true],
		] as const)
			test(`the switch-off holds its token until that sweep is over: ${name}`, async () => {
				const held = isStreamReconcileHoldReleased();
				try {
					setStreamReconcileHoldReleasedForTest(released);
					onFile = true;
					// Boot does not wait for the sweep.
					await initWifiRoaming({ level: config }, twoRadio, dir);
					expect(wifiRoamingRunning()).toBe(!twoRadio);
					const procedure = createTurnOffWifiRoamingProcedure({
						settings: async () => ({
							getConfig: () => ({ wifi_roaming: { level: config } }),
							saveConfig: () => undefined,
						}),
						turnOff: turnOffWifiRoaming,
					});
					expect(
						await call(procedure, undefined, {
							context: {
								isAuthenticated: () => true,
								markActive: () => undefined,
							} as never,
						}),
					).toEqual({ success: true });
					off.resolve();
					const running = await nextSweep(1);
					await Bun.sleep(20);
					expect(sweeps).toHaveLength(1);
					expect(running.stopped).toBe(0);
					expect(tokens()).toBe(1);
					running.done();
					await Bun.sleep(0);
					expect(tokens()).toBe(0);
				} finally {
					setStreamReconcileHoldReleasedForTest(held);
				}
			});

		test("steer itself takes care of what is left, so no sweep is built", async () => {
			onFile = true;
			await start({ level: "steer" });
			expect(sweeps).toHaveLength(0);
			expect(built).toHaveLength(1);
		});

		for (const [name, config, twoRadio] of [
			["off", { level: "off" }, false],
			["no setting", undefined, false],
			["observe", { level: "observe" }, false],
			["steer beside the two-radio coordinator", { level: "steer" }, true],
			["rescue beside the two-radio coordinator", { level: "rescue" }, true],
		] as const)
			test(`${name}: the locks an earlier start left are taken off, once`, async () => {
				onFile = true;
				await initWifiRoaming(config, twoRadio, dir);
				expect(sweeps).toHaveLength(1);
				expect(built).toHaveLength(0);
				// Still running: not another one beside it.
				await stopWifiRoaming();
				expect(sweeps[0]?.stopped).toBe(1);
				await initWifiRoaming(config, twoRadio, dir);
				expect(sweeps).toHaveLength(1);
				sweeps[0]?.done();
				await Bun.sleep(0);
				// Over: the next start looks again.
				await stopWifiRoaming();
				await initWifiRoaming(config, twoRadio, dir);
				expect(sweeps).toHaveLength(2);
			});
	});

	test("the boot starts it after steering and before the shaper, behind the non-critical guard, and shutdown stops it", () => {
		const main = readFileSync(join(import.meta.dir, "..", "main.ts"), "utf8");
		const steering = main.indexOf('guardNonCritical("uplink-steering"');
		const roaming = main.indexOf('guardNonCritical("wifi-roaming"');
		const shaper = main.indexOf('guardNonCritical("uplink-shaper"');
		expect(steering).toBeGreaterThan(0);
		expect(roaming).toBeGreaterThan(steering);
		expect(shaper).toBeGreaterThan(roaming);
		expect(main).toMatch(
			/stopUplinkShaper,\s*stopWifiRoaming,\s*stopGatewayRoutes,/,
		);
		// It is handed the config's roaming section and the two-radio flag.
		expect(main.replace(/\s+/g, " ")).toContain(
			"configureWifiRoaming({ stream: getStreamSessionSnapshot });",
		);
		expect(main.replace(/\s+/g, " ")).toContain(
			"await initWifiRoaming(config.wifi_roaming, config.two_radio_enabled === true);",
		);
	});

	test("shutdown awaits the observer's stop before the streaming shutdown and exit", async () => {
		const order: string[] = [];
		const drained = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		handleTerminationSignal("SIGTERM", {
			stopWifiRoaming: async () => {
				order.push("roaming-stop");
				await drained.promise;
				order.push("roaming-drained");
			},
			stopSrtIngest: async () => {},
			stopDmesgWatchers: () => {},
			gracefulShutdown: async () => {
				order.push("streaming");
			},
			exit: () => {
				order.push("exit");
				finished.resolve();
			},
		});
		await Bun.sleep(10);
		expect(order).toEqual(["roaming-stop"]);
		drained.resolve();
		await finished.promise;
		expect(order).toEqual([
			"roaming-stop",
			"roaming-drained",
			"streaming",
			"exit",
		]);
	});
});
