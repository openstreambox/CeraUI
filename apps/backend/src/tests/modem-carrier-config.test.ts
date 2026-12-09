import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	CarrierConfigStatusOutput,
	SetCarrierConfigInput,
} from "@ceraui/rpc/schemas";
import { switchCarrierConfig } from "../modules/modems/carrier-config.ts";
import {
	type CarrierConfigDevice,
	matchCarrierConfigDevice,
} from "../modules/modems/carrier-config-device.ts";
import {
	executeRm520Switch,
	parseDellCarrierConfigs,
	parseRm520AutoSel,
	parseRm520CarrierConfigs,
	qmiActivationRequested,
	rm520SwitchCommands,
} from "../modules/modems/carrier-config-protocol.ts";
import { watchCarrierConfig } from "../modules/modems/carrier-config-watch.ts";
import {
	readMutationEntry,
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import { beginModemMutation } from "../modules/modems/mutation-lease.ts";
import { setForwardActive } from "../modules/streaming/forward-activity.ts";
import { resetLifecycleInterlock } from "../modules/streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";

const dellList = `Total configurations: 2
Configuration 1:
 Description: GCF
 Type:        software
 Size:        67288
 Status:      Active
 Version:     0x8E0000D
 ID:          7E:6C:43:BB

Configuration 2:
 Description: ATT
 Type:        software
 Size:        65404
 Status:      Inactive
 Version:     0x8E0001A
 ID:          04:17:EB:CD`;

const rmList = `+QMBNCFG: "List",0,1,1,"TEF_Spain_Commercial",0x0A010C00,202302071
+QMBNCFG: "List",1,0,0,"ROW_Commercial",0x0A010809,202401151
OK`;

test("reads the installed Dell configs and requires exactly one active software config", () => {
	expect(parseDellCarrierConfigs(dellList)?.active.name).toBe("GCF");
	expect(parseDellCarrierConfigs(dellList)?.options[1]).toEqual({
		id: "04:17:EB:CD",
		name: "ATT",
		revision: "08E0001A",
	});
	expect(
		parseDellCarrierConfigs(dellList.replace("Inactive", "Active")),
	).toBeUndefined();
	expect(
		parseDellCarrierConfigs(
			dellList.replace("configurations: 2", "configurations: 3"),
		),
	).toBeUndefined();
});

test("reads installed MBNs, rejects a selected-only snapshot, and reads AutoSel independently", () => {
	expect(parseRm520CarrierConfigs(rmList)?.active.name).toBe(
		"TEF_Spain_Commercial",
	);
	expect(
		parseRm520CarrierConfigs(rmList.replace(",1,1,", ",1,0,")),
	).toBeUndefined();
	expect(parseRm520AutoSel('+QMBNCFG: "AutoSel",1\r\nOK\r\n')).toBe(true);
	expect(parseRm520AutoSel('AT+QMBNCFG="AutoSel",0')).toBeUndefined();
});

test("a manual switch disables AutoSel before selection and resets only after verifying it", () => {
	const manual = parseRm520CarrierConfigs(rmList)?.options[1];
	if (!manual) throw new Error("Missing fixture option");
	expect(rm520SwitchCommands(manual, false)).toEqual([
		'AT+QMBNCFG="AutoSel",0',
		'AT+QMBNCFG="Deactivate"',
		'AT+QMBNCFG="Select","ROW_Commercial"',
		'AT+QMBNCFG="AutoSel"',
		"AT+CFUN=1,1",
	]);
	expect(rm520SwitchCommands(undefined, true)).toEqual([
		'AT+QMBNCFG="AutoSel",1',
		'AT+QMBNCFG="AutoSel"',
		"AT+CFUN=1,1",
	]);
	expect(rm520SwitchCommands(manual, true)).toEqual([
		'AT+QMBNCFG="AutoSel",0',
		'AT+QMBNCFG="Deactivate"',
		'AT+QMBNCFG="Select","ROW_Commercial"',
		'AT+QMBNCFG="AutoSel",1',
		'AT+QMBNCFG="AutoSel"',
		"AT+CFUN=1,1",
	]);
});

test("refuses to reset if a manual choice is selected with AutoSel still on", async () => {
	const commands: string[] = [];
	expect(
		await executeRm520Switch(pick, false, async (command) => {
			commands.push(command);
			return command === 'AT+QMBNCFG="AutoSel"'
				? '+QMBNCFG: "AutoSel",1\nOK\n'
				: "OK";
		}),
	).toBe(false);
	expect(commands).toContain('AT+QMBNCFG="Select","ROW_Commercial"');
	expect(commands).not.toContain("AT+CFUN=1,1");
});

test("Dell activation is submitted if requested despite endpoint hangup or exit 139", () => {
	const requested = "[/dev/cdc-wdm0] Successfully requested config activation";
	expect(
		qmiActivationRequested({
			stdout: requested,
			stderr: "error: operation failed: endpoint hangup",
			code: 1,
		}),
	).toBe(true);
	expect(
		qmiActivationRequested({ stdout: requested, stderr: "", code: 139 }),
	).toBe(true);
	expect(
		qmiActivationRequested({
			stdout: "",
			stderr: "endpoint hangup",
			code: 139,
		}),
	).toBe(false);
	expect(qmiActivationRequested({ stdout: "", stderr: "", code: 0 })).toBe(
		false,
	);
});

const active = { name: "ATT", revision: "08E0001A" };

test("ignores pre-reset and unregistered readings and uses the full 120 s deadline", async () => {
	let now = 0;
	const result = await watchCarrierConfig({
		family: "dell",
		active,
		deadline: 120_000,
		now: () => now,
		wait: async (ms) => {
			now += ms;
		},
		observe: async () => ({
			config: active,
			reset: now > 30_000,
			connected: false,
		}),
	});
	expect(result).toEqual({ status: "revert" });
	expect(now).toBe(120_000);
});

test("returns the selected config only after the new modem incarnation connects", async () => {
	let now = 0;
	expect(
		await watchCarrierConfig({
			family: "dell",
			active,
			deadline: 120_000,
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
			observe: async () => ({
				config: active,
				reset: now > 30_000,
				connected: now > 55_000,
			}),
		}),
	).toEqual({ status: "switched", name: "ATT" });
});

test("reports the ModemManager switch-back even if the second reset is still settling", async () => {
	let now = 0;
	const journal =
		"<wrn> [modem2] carrier config switching needed: 'ATT' -> 'GCF'\n<msg> [modem3] carrier config switching not needed: already using 'GCF'";
	expect(
		await watchCarrierConfig({
			family: "dell",
			active,
			deadline: 120_000,
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
			observe: async () => ({
				reset: true,
				connected: false,
				journal,
				modemIndex: "2",
			}),
		}),
	).toEqual({ status: "switched_back", name: "GCF" });
	expect(now).toBe(0);
});

test("ignores another modem's journal and detects a connected switch-back by comparison", async () => {
	let now = 0;
	expect(
		await watchCarrierConfig({
			family: "dell",
			active,
			deadline: 120_000,
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
			observe: async () => ({
				reset: true,
				connected: now >= 60_000,
				modemIndex: "3",
				config: { name: "GCF", revision: "08E0000D" },
				journal:
					"<wrn> [modem2] carrier config switching needed: 'ATT' -> 'A2'",
			}),
		}),
	).toEqual({ status: "switched_back", name: "GCF" });
	expect(now).toBe(60_000);
});

const previous = {
	name: "TEF_Spain_Commercial",
	id: "TEF_Spain_Commercial",
	revision: "0A010C00",
};
const pick = {
	name: "ROW_Commercial",
	id: "ROW_Commercial",
	revision: "0A010809",
};
const input: SetCarrierConfigInput = {
	stableKey: "fixture-port",
	device: "1",
	confirmed: true,
	choice: { mode: "manual", id: pick.id },
};
const source: CarrierConfigDevice = {
	index: 1,
	generation: "first",
	device: "/sys/devices/fixture",
	serial: "a".repeat(64),
	family: "rm520",
	port: "ttyUSB2",
	mbim: false,
	connected: true,
	config: previous,
};

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "carrier-config-journal-"));
	setMutationJournalDeps({ dir });
	resetLifecycleInterlock();
	resetRecoveryBarrier();
});

afterEach(async () => {
	setForwardActive(false);
	resetLifecycleInterlock();
	resetMutationJournalDeps();
	await rm(dir, { force: true, recursive: true });
});

function transaction() {
	let now = 0;
	let device = source;
	let autoSel = true;
	const writes: Array<{
		name: string | undefined;
		automatic: boolean;
		at: number;
	}> = [];
	const operation = {
		status: { status: "idle" } as CarrierConfigStatusOutput,
		cancelled: false,
	};
	const deps: NonNullable<Parameters<typeof switchCarrierConfig>[2]> = {
		target: async () => source,
		catalog: async () => ({
			options: [previous, pick],
			active: previous,
			autoSel: true,
		}),
		find: async (anchor) => matchCarrierConfigDevice(anchor, [device]),
		autoSel: async () => autoSel,
		readJournal: async () => "",
		now: () => now,
		wait: async (ms) => {
			now += ms;
		},
		write: async (_target, config, automatic, reset) => {
			const entry = await readMutationEntry(input.stableKey);
			expect(entry?.state).toBe("executing");
			expect(entry?.preState).toMatchObject({
				format: "carrier-config-v1",
				config: previous,
				autoSel: true,
			});
			writes.push({ name: config?.name, automatic, at: now });
			reset();
			autoSel = automatic;
			device = {
				...source,
				index: device.index + 1,
				generation: `generation-${device.index + 1}`,
				connected: config?.id !== pick.id,
				config: config ?? previous,
			};
			return true;
		},
	};
	return { deps, operation, writes };
}

test("journals the active MBN and AutoSel before writing, then explicitly restores them on timeout", async () => {
	const { deps, operation, writes } = transaction();
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "restored",
		name: previous.name,
	});
	expect(writes).toEqual([
		{ name: pick.name, automatic: false, at: 0 },
		{ name: previous.name, automatic: true, at: 120_000 },
	]);
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
});

test("cancellation restores the recorded package without waiting for the deadline", async () => {
	const { deps, operation, writes } = transaction();
	const write = deps.write;
	deps.write = async (...args) => {
		const result = await write(...args);
		operation.cancelled = true;
		return result;
	};
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "restored",
		name: previous.name,
	});
	expect(writes[1]?.at).toBe(0);
});

test("refuses streaming, another mutation, and an unreadable previous configuration without writing", async () => {
	const { deps, operation, writes } = transaction();
	setForwardActive(true);
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "refused",
		reason: "streaming_active",
	});
	setForwardActive(false);
	const held = beginModemMutation(input.stableKey);
	if (!held.ok) throw new Error("Could not acquire test lease");
	try {
		expect(await switchCarrierConfig(input, operation, deps)).toEqual({
			status: "refused",
			reason: "mutation_in_progress",
		});
	} finally {
		held.lease.release();
	}
	deps.catalog = async () => undefined;
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "refused",
		reason: "previous_unreadable",
	});
	expect(writes).toEqual([]);
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
});

test("follows a USB serial or MM device path and ignores a recycled MM index", () => {
	const recycled = {
		...source,
		device: "/sys/devices/other",
		serial: "b".repeat(64),
	};
	const returned = {
		...source,
		device: "/sys/devices/moved",
		index: 6,
		generation: "second",
	};
	expect(matchCarrierConfigDevice(source, [recycled, returned])).toEqual(
		returned,
	);
	expect(matchCarrierConfigDevice(source, [recycled])).toBeUndefined();
	expect(
		matchCarrierConfigDevice({ family: "rm520", device: source.device }, [
			recycled,
			{ ...source, index: 7 },
		])?.index,
	).toBe(7);
	expect(
		matchCarrierConfigDevice(source, [
			returned,
			{ ...returned, device: recycled.device },
		]),
	).toBeUndefined();
});
