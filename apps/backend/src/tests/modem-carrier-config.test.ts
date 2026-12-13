import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CarrierConfigStatusOutput,
	MODEM_MUTATION_JOURNAL_VERSION,
	type SetCarrierConfigInput,
} from "@ceraui/rpc/schemas";
import {
	getCarrierConfigStatus,
	recoverCarrierConfigJournal,
	replayCarrierConfig,
	switchCarrierConfig,
} from "../modules/modems/carrier-config.ts";
import {
	type CarrierConfigDevice,
	exchangeCarrierReset,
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
import { FreeAtReadError } from "../modules/modems/free-at-session.ts";
import {
	commitMutationEntry,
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
			registered: false,
			generation: "new",
		}),
	});
	expect(result).toEqual({ status: "revert" });
	expect(now).toBe(120_000);
});

test("returns the selected config only after the new modem incarnation registers", async () => {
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
				registered: now > 55_000,
				generation: "new",
			}),
		}),
	).toEqual({ status: "switched", name: "ATT" });
});

test("keeps watching when the mapping message precedes a second reset that never returns", async () => {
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
				registered: false,
				generation: "mapping",
				journal,
				modemIndex: "2",
			}),
		}),
	).toEqual({ status: "revert", mappingGeneration: "mapping" });
	expect(now).toBe(120_000);
});

test("mapping settles on the second USB generation and stays cancellable before it", async () => {
	const journal =
		"<wrn> [modem2] carrier config switching needed: 'ATT' -> 'GCF'";
	async function attempt(cancel: boolean) {
		let now = 0;
		const result = await watchCarrierConfig({
			family: "dell",
			active,
			deadline: 120_000,
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
			cancelled: () => cancel && now >= 4_000,
			observe: async () => ({
				reset: true,
				registered: true,
				journal,
				modemIndex: "2",
				generation: now < 6_000 ? "mapping" : "mapped",
				config: { name: "GCF", revision: "08E0000D" },
			}),
		});
		return { result, now };
	}
	expect(await attempt(false)).toEqual({
		result: { status: "switched_back", name: "GCF" },
		now: 6_000,
	});
	expect(await attempt(true)).toEqual({
		result: { status: "revert", mappingGeneration: "mapping" },
		now: 4_000,
	});
});

test("ignores another modem's journal and detects a registered switch-back by comparison", async () => {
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
				registered: now >= 60_000,
				generation: "new",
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
	registered: true,
	stableKey: input.stableKey,
	unitLinkId: "fixture-unit",
	config: previous,
};

let dir: string;
const historyDir = "CERALIVE_CARRIER_CONFIG_CHOICES_DIR";
const originalHistoryDir = process.env[historyDir];
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "carrier-config-journal-"));
	process.env[historyDir] = join(dir, "choices");
	setMutationJournalDeps({ dir });
	resetLifecycleInterlock();
	resetRecoveryBarrier();
});

afterEach(async () => {
	setForwardActive(false);
	resetLifecycleInterlock();
	resetMutationJournalDeps();
	if (originalHistoryDir === undefined) delete process.env[historyDir];
	else process.env[historyDir] = originalHistoryDir;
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
				registered: config?.id !== pick.id,
				config: config ?? previous,
			};
			return true;
		},
	};
	return { deps, operation, writes };
}

test("startup replay ignores Dell's cached old value before the activation reset", async () => {
	const { deps } = transaction();
	const before = { id: "7E:6C:43:BB", name: "GCF", revision: "08E0000D" };
	const outgoing: CarrierConfigDevice = {
		...source,
		family: "dell",
		config: before,
	};
	const after = { ...outgoing, index: 2, generation: "booted", config: active };
	let restored = false;
	const writes: string[] = [];
	deps.find = async () => {
		if (restored) return { ...outgoing, index: 3, generation: "restored" };
		return deps.now() < 4_000 ? outgoing : after;
	};
	deps.catalog = async (target) => ({
		options: [before, { id: "04:17:EB:CD", ...active }],
		active:
			target.generation === outgoing.generation
				? before
				: { id: "04:17:EB:CD", ...active },
	});
	deps.write = async (target, config, _auto, reset) => {
		writes.push(`${target.generation}:${config?.name}`);
		reset();
		restored = true;
		return true;
	};
	expect(
		await replayCarrierConfig(
			input.stableKey,
			{
				format: "carrier-config-v1",
				anchor: outgoing,
				config: before,
			},
			deps,
		),
	).toBe("restored");
	expect(writes).toEqual(["booted:GCF"]);
});

function dellTransaction() {
	const { deps, operation } = transaction();
	const before = { id: "7E:6C:43:BB", name: "GCF", revision: "08E0000D" };
	const requested = { id: "04:17:EB:CD", ...active };
	const outgoing: CarrierConfigDevice = {
		...source,
		family: "dell",
		config: before,
	};
	let current = outgoing;
	const writes: string[] = [];
	deps.target = async () => outgoing;
	deps.catalog = async () => ({ options: [before, requested], active: before });
	deps.find = async () => current;
	deps.write = async (_target, _config, _automatic, reset) => {
		writes.push(requested.name);
		reset();
		current = {
			...outgoing,
			index: 2,
			generation: "switch",
			config: requested,
		};
		return true;
	};
	return {
		before,
		requested,
		outgoing,
		deps,
		writes,
		current: (value: CarrierConfigDevice) => {
			current = value;
		},
		switchConfig: () =>
			switchCarrierConfig(
				{ ...input, choice: { mode: "manual", id: requested.id } },
				operation,
				deps,
			),
	};
}

test("a recorded Dell choice waits for post-reboot registration and reports the SIM remap", async () => {
	const tx = dellTransaction();
	expect(await tx.switchConfig()).toEqual({
		status: "switched",
		name: tx.requested.name,
	});
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
	const rebooted = { ...tx.outgoing, generation: "reboot" };
	tx.current({ ...rebooted, registered: false });
	expect(await getCarrierConfigStatus(input.stableKey, tx.deps)).toEqual({
		status: "checking_remap",
	});
	tx.current(rebooted);
	expect(await getCarrierConfigStatus(input.stableKey, tx.deps)).toEqual({
		status: "switched_back",
		name: tx.before.name,
	});
	tx.current({ ...rebooted, unitLinkId: "replacement-unit" });
	expect(await getCarrierConfigStatus(input.stableKey, tx.deps)).toEqual({
		status: "idle",
	});
	expect(tx.writes).toEqual([tx.requested.name]);
});

test("an unwritable notice store leaves a confirmed Dell switch and later mutations available", async () => {
	await writeFile(join(dir, "choices"), "not a directory");
	const tx = dellTransaction();
	expect(await tx.switchConfig()).toEqual({
		status: "switched",
		name: tx.requested.name,
	});
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
	const acquired = beginModemMutation(input.stableKey);
	expect(acquired.ok).toBe(true);
	if (acquired.ok) acquired.lease.release();
});

test("a failed Dell notice update cannot report an older choice as switched back", async () => {
	const tx = dellTransaction();
	expect(await tx.switchConfig()).toEqual({
		status: "switched",
		name: tx.requested.name,
	});

	const next = { id: "A1:B2:C3:D4", name: "NEW_CARRIER", revision: "08E0000E" };
	const source = { ...tx.outgoing, generation: "switch", config: tx.requested };
	tx.deps.target = async () => source;
	tx.deps.catalog = async () => ({
		options: [tx.requested, next],
		active: tx.requested,
	});
	tx.deps.write = async (_target, _config, _automatic, reset) => {
		reset();
		tx.current({ ...source, generation: "next-switch", config: next });
		return true;
	};

	const choices = join(dir, "choices");
	const oldChoices = join(dir, "old-choices");
	await rename(choices, oldChoices);
	await writeFile(choices, "notice store temporarily unavailable");
	expect(
		await switchCarrierConfig(
			{ ...input, choice: { mode: "manual", id: next.id } },
			{ status: { status: "idle" }, cancelled: false },
			tx.deps,
		),
	).toEqual({ status: "switched", name: next.name });
	await unlink(choices);
	await rename(oldChoices, choices);

	tx.current({ ...source, generation: "reboot", config: next });
	expect(await getCarrierConfigStatus(input.stableKey, tx.deps)).toEqual({
		status: "idle",
	});
});

test("a failed Dell dispatch fence refuses the switch and releases the mutation lease", async () => {
	await writeFile(join(dir, "carrier-dispatches"), "not a directory");
	const tx = dellTransaction();
	expect(await tx.switchConfig()).toEqual({
		status: "refused",
		reason: "mutation_blocked",
	});
	expect(tx.writes).toEqual([]);
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
	const acquired = beginModemMutation(input.stableKey);
	expect(acquired.ok).toBe(true);
	if (acquired.ok) acquired.lease.release();
});

test.each(["rm520", "dell"] as const)(
	"an unreadable notice store cannot stop %s hardware replay",
	async (family) => {
		await writeFile(join(dir, "choices"), "not a directory");
		const { deps } = transaction();
		const saved =
			family === "rm520"
				? previous
				: { id: "7E:6C:43:BB", name: "GCF", revision: "08E0000D" };
		const changed =
			family === "rm520" ? pick : { id: "04:17:EB:CD", ...active };
		const writes: string[] = [];
		let current = { ...source, family, generation: "reboot", config: changed };
		const preState = {
			format: "carrier-config-v1",
			anchor: {
				family,
				device: source.device,
				generation: source.generation,
				serial: source.serial,
				unitLinkId: source.unitLinkId,
			},
			config: saved,
			...(family === "rm520" ? { autoSel: true } : {}),
		};
		const at = Date.now();
		await commitMutationEntry({
			version: MODEM_MUTATION_JOURNAL_VERSION,
			stableKey: input.stableKey,
			kind: "modem-config",
			attemptId: crypto.randomUUID(),
			state: "executing",
			startedAt: at,
			updatedAt: at,
			preState,
			history: [
				{ state: "armed", at },
				{ state: "executing", at },
			],
		});
		deps.catalog = async () => ({
			options: [saved, changed],
			active: changed,
			autoSel: false,
		});
		deps.find = async () => current;
		deps.autoSel = async () => current.generation === "restored";
		deps.write = async (target, config, _autoSel, reset) => {
			if (config?.id !== saved.id) return false;
			writes.push(config.id);
			reset();
			current = { ...target, family, generation: "restored", config: saved };
			return true;
		};
		expect(
			await recoverCarrierConfigJournal(input.stableKey, preState, deps),
		).toBe("restored");
		expect(writes).toEqual([saved.id]);
	},
);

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

test("cancellation waits through the outgoing incarnation and retries a disappearing restore port", async () => {
	const { deps, operation } = transaction();
	const writes: string[] = [];
	let restored = false;
	const returning: CarrierConfigDevice = {
		...source,
		index: 2,
		generation: "returning",
		config: pick,
	};
	const ready: CarrierConfigDevice = {
		...returning,
		index: 3,
		generation: "ready",
	};
	deps.find = async () => {
		if (restored)
			return { ...ready, index: 4, generation: "restored", config: previous };
		if (deps.now() < 2_000) return source;
		if (deps.now() < 4_000) return undefined;
		return deps.now() < 6_000 ? returning : ready;
	};
	deps.autoSel = async () => restored;
	deps.write = async (target, config, _automatic, reset) => {
		writes.push(target.generation);
		if (config?.id === pick.id) {
			reset();
			operation.cancelled = true;
			return true;
		}
		if (target.generation !== ready.generation) {
			reset();
			return false;
		}
		reset();
		restored = true;
		return true;
	};
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "restored",
		name: previous.name,
	});
	expect(writes).toEqual(["first", "returning", "ready"]);
});

test("a rejected RM520 reset restores the partially changed settings on the same unit", async () => {
	const { deps, operation } = transaction();
	let current = source;
	let autoSel = true;
	const attempted: string[] = [];
	deps.find = async () => current;
	deps.autoSel = async () => autoSel;
	deps.write = async (target, config, automatic, reset) => {
		attempted.push(target.generation);
		autoSel = automatic;
		if (config?.id === pick.id) {
			current = { ...source, config: pick };
			operation.cancelled = true;
			await exchangeCarrierReset(async () => {
				throw new FreeAtReadError("modem-error");
			}, reset);
			return false;
		}
		await exchangeCarrierReset(async () => "OK", reset);
		current = { ...source, generation: "restored" };
		return true;
	};
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "restored",
		name: previous.name,
	});
	expect(attempted).toEqual([source.generation, source.generation]);
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
});

test("registration on the selected MBN confirms without a bearer or an MM carrier reading", async () => {
	const { deps, operation } = transaction();
	let dispatched = false;
	const { config: _old, ...returned } = source;
	const registered = {
		...returned,
		index: 2,
		generation: "second",
		registered: true,
	};
	deps.find = async () => (dispatched ? registered : source);
	deps.catalog = async (device) =>
		device.generation === source.generation
			? { options: [previous, pick], active: previous, autoSel: true }
			: { options: [previous, pick], active: pick, autoSel: false };
	let writeCount = 0;
	deps.write = async (_target, _config, _automatic, reset) => {
		if (++writeCount > 1) return false;
		dispatched = true;
		reset();
		return true;
	};
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "switched",
		name: pick.name,
	});
	expect(writeCount).toBe(1);
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
});

test("a move to another stable key never spends the old lease on the new port", async () => {
	const { deps, operation } = transaction();
	const moved = {
		...source,
		index: 2,
		generation: "moved",
		stableKey: "other-port",
		device: "/sys/devices/other",
		config: pick,
	};
	deps.find = async () => moved;
	const writes: string[] = [];
	deps.write = async (target, _config, _automatic, reset) => {
		writes.push(target.stableKey ?? "unresolved");
		reset();
		operation.cancelled = true;
		return true;
	};
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "failed",
	});
	expect(writes).toEqual([input.stableKey]);
	expect((await readMutationEntry(input.stableKey))?.state).toBe("failed");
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

test("an admitted model with no unique unit proof creates neither a journal entry nor a write", async () => {
	const { deps, operation, writes } = transaction();
	const { serial: _serial, unitLinkId: _unitLinkId, ...unproven } = source;
	deps.target = async () => unproven;
	expect(await switchCarrierConfig(input, operation, deps)).toEqual({
		status: "refused",
		reason: "identity_unresolved",
	});
	expect(writes).toEqual([]);
	expect(await readMutationEntry(input.stableKey)).toBeUndefined();
	expect(
		await replayCarrierConfig(
			input.stableKey,
			{
				format: "carrier-config-v1",
				anchor: unproven,
				config: previous,
				autoSel: true,
			},
			deps,
		),
	).toBe("failed");
	expect(writes).toEqual([]);
});

test("follows a unique USB serial and refuses reused paths and duplicate identities", () => {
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
		]),
	).toBeUndefined();
	expect(matchCarrierConfigDevice(source, [source, returned])).toBeUndefined();
	expect(
		matchCarrierConfigDevice(source, [
			returned,
			{ ...returned, device: recycled.device },
		]),
	).toBeUndefined();
});
