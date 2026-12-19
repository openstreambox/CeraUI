/*
 * The configure procedure reports a modem restart to the dialog.
 *
 * A network-type change on an FM350-GL (firmware 81600.0000.00.29.18.01)
 * restarts the module after the write. The modem leaves the roster for about
 * two minutes, so the dialog has to be told; without `restarting` it waits for
 * an echo that never comes and snaps the form back to the old type.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import * as runner from "../helpers/run.ts";
import * as mockService from "../mocks/mock-service.ts";
import { resetGsmAutoconfigProbe } from "../modules/modems/gsm-autoconfig.ts";
import { resetGsmConnections } from "../modules/modems/gsm-connections.ts";
import {
	refreshModemIdPaths,
	resetModemWireProducer,
	setModemIdPathReader,
} from "../modules/modems/modem-wire-producer.ts";
import { setNetworkTypeRestartDepsForTest } from "../modules/modems/modems.ts";
import {
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import { resetNetworkTypeRestartChecksForTest } from "../modules/modems/network-type-restart-check.ts";
import { resetLifecycleInterlock } from "../modules/streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";
import { configureModemProcedure } from "../rpc/procedures/modems.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { confirmModemIdentityReads } from "./helpers/modem-identity-read.ts";

const UUID = "00000000-0000-4000-8000-000000000286";
const originalJournal = process.env.CERALIVE_MODEM_MUTATION_DIR;
let scratch: string;
const commands: string[] = [];
const restarts: string[] = [];

beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "configure-restart-"));
	process.env.CERALIVE_MODEM_MUTATION_DIR = scratch;
	commands.length = 0;
	restarts.length = 0;
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	setModem(0, {
		ifname: "enx0a0b0c0d0e0f",
		name: "FM350-GL",
		model: "FM350-GL",
		firmware: "81600.0000.00.29.18.01",
		sim_network: "",
		network_type: {
			supported: {
				"4g": { allowed: "4g", preferred: "none" },
				"5g4g3g": { allowed: "3g|4g|5g", preferred: "4g" },
			},
			active: "5g4g3g",
		},
		config: {
			conn: UUID,
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
			roaming: false,
			network: "",
		},
	});
	setModemIdPathReader(
		async () => new Map([["enx0a0b0c0d0e0f", "synthetic-fm350-port"]]),
	);
	await refreshModemIdPaths();
	setNetworkTypeRestartDepsForTest({
		stableKeyFor: () => "synthetic-key",
		resolve: async (ifname, stableKey) => ({
			stableKey: stableKey ?? "synthetic-key",
			ifname,
			usbDir: "/sys/devices/synthetic/1-1.2",
			vidPid: "0e8d:7127",
			device: "1:19",
		}),
		readable: async () => true,
		bound: async () => true,
		claim: () => ({
			ok: true,
			claim: {
				release: () => {},
				run: async (reason) => {
					restarts.push(reason);
					return { kind: "dispatched" };
				},
			},
		}),
		expect: () => {},
	});
	spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
	confirmModemIdentityReads();
	spyOn(runner, "run").mockImplementation(async (binary, args) => {
		commands.push(`${binary} ${args.join(" ")}`);
		if (binary === "mmcli" && args.some((a) => a.startsWith("--set-allowed")))
			throw new Error("Serial command timed out");
		if (binary === "nmcli") {
			if (args[0] === "con" && args[1] === "modify") return "";
			if (args.join(" ") === "--terse --fields uuid,type,state connection show")
				return `${UUID}:gsm:`;
			const getValues = args.indexOf("--get-values");
			if (getValues >= 0)
				return (args[getValues + 1] ?? "")
					.split(",")
					.map(() => "\n")
					.join("");
		}
		return "";
	});
});

afterEach(async () => {
	mock.restore();
	setNetworkTypeRestartDepsForTest(null);
	resetNetworkTypeRestartChecksForTest();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	setModemIdPathReader(null);
	resetModemWireProducer();
	for (const id of getModemIds()) removeModem(id);
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	if (originalJournal === undefined)
		delete process.env.CERALIVE_MODEM_MUTATION_DIR;
	else process.env.CERALIVE_MODEM_MUTATION_DIR = originalJournal;
	await rm(scratch, { recursive: true, force: true });
});

test("a network-type change that restarted the modem says so in the reply", async () => {
	const result = await call(
		configureModemProcedure,
		{
			device: "0",
			network_type: "4g",
			roaming: false,
			network: "",
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
		},
		{ context: makeRpcContext() },
	);

	expect(result.success).toBe(true);
	expect(result.restarting).toBe(true);
	expect(restarts).toEqual(["network-type"]);
	expect(commands.some((c) => c.includes("--set-allowed-modes=4g"))).toBe(true);
});
