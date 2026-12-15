import { afterEach, describe, expect, test } from "bun:test";
import { call } from "@orpc/server";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { resetWifiMutationTokensForTests } from "../../modules/wifi/wifi-mutation-tokens.ts";
import type { RPCContext } from "../types.ts";
import { createTurnOffWifiRoamingProcedure } from "./wifi-roaming.procedure.ts";

const context = (authed = true) =>
	({
		isAuthenticated: () => authed,
		markActive: () => undefined,
	}) as unknown as RPCContext;

function make(wifi_roaming: RuntimeConfig["wifi_roaming"], fails = false) {
	const config: Pick<RuntimeConfig, "wifi_roaming"> =
		wifi_roaming === undefined ? {} : { wifi_roaming };
	const log: string[] = [];
	const procedure = createTurnOffWifiRoamingProcedure({
		settings: async () => ({
			getConfig: () => config,
			saveConfig: () => {
				if (fails) throw new Error("disk");
				log.push(`saved ${config.wifi_roaming?.level}`);
			},
		}),
		turnOff: async () => {
			log.push("off");
			// The locks come off later; the answer does not wait for that.
			await new Promise<void>(() => undefined);
		},
	});
	return {
		config,
		log,
		run: (c = context()) => call(procedure, undefined, { context: c }),
	};
}

// The cleanup here never ends, and neither would its token.
afterEach(() => resetWifiMutationTokensForTests());

describe("switching Wi-Fi roaming off", () => {
	test("saves the level, keeps the rest, and then takes the locks off", async () => {
		for (const level of ["steer", "rescue", "observe"] as const) {
			const p = make({ level, exclude: ["02:00:00:00:00:0a"] });
			expect(await p.run()).toEqual({ success: true });
			expect(p.config.wifi_roaming).toEqual({
				level: "off",
				exclude: ["02:00:00:00:00:0a"],
			});
			expect(p.log).toEqual(["saved off", "off"]);
		}
	});

	test("off already, or never set: nothing is written and nothing is started", async () => {
		for (const set of [undefined, { level: "off" }] as const) {
			const p = make(set);
			expect(await p.run()).toEqual({ success: true });
			expect(p.config.wifi_roaming).toEqual(set);
			expect(p.log).toEqual([]);
		}
	});

	test("a second call changes nothing", async () => {
		const p = make({ level: "steer" });
		await p.run();
		await p.run();
		expect(p.log).toEqual(["saved off", "off"]);
	});

	test("what could not be saved is not done", async () => {
		const p = make({ level: "steer" }, true);
		await expect(p.run()).rejects.toThrow("disk");
		expect(p.config.wifi_roaming).toEqual({ level: "steer" });
		expect(p.log).toEqual([]);
	});

	test("a switch-off that fails does not take the answer, or the backend, with it", async () => {
		const p = createTurnOffWifiRoamingProcedure({
			settings: async () => ({
				getConfig: () => ({ wifi_roaming: { level: "steer" } }),
				saveConfig: () => undefined,
			}),
			turnOff: () => Promise.reject(new Error("bus")),
		});
		expect(await call(p, undefined, { context: context() })).toEqual({
			success: true,
		});
		await Bun.sleep(0);
	});

	test("only for someone who is logged in", async () => {
		const p = make({ level: "steer" });
		await expect(p.run(context(false))).rejects.toThrow("Authentication");
		expect(p.config.wifi_roaming?.level).toBe("steer");
		expect(p.log).toEqual([]);
	});
});
