/**
 * A power cut during a modem change, with the modem not yet enumerated when
 * startup replay runs. Replay cannot roll it back and quarantines the row; when
 * the modem appears later the row used to land in `failed` and stay there,
 * holding the modem out of every stream until an operator pressed Check.
 *
 * The same proof the operator's Check runs now finishes what replay could not:
 * the same unit, a state equal to the journaled one, router-subnet's own record
 * check. Everything else that refuses today keeps refusing.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MODEM_MUTATION_JOURNAL_VERSION,
	type ModemMutationEntry,
	type ModemMutationKind,
	type ModemMutationState,
} from "@ceraui/rpc/schemas";

import * as udev from "../modules/modems/modem-id-path-source.ts";
import { retireReturnedReplayRow } from "../modules/modems/mutation-acknowledge.ts";
import {
	reconcileReturnedMutationBlocks,
	resetMutationBlockDeps,
	setMutationBlockDeps,
} from "../modules/modems/mutation-blocks.ts";
import {
	commitMutationEntry,
	defaultMutationJournalFs,
	listMutationEntries,
	readMutationEntry,
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import { withMutationJournalChange } from "../modules/modems/mutation-journal-revision.ts";
import {
	owesReplayRollback,
	REPLAY_ABSENT_DETAIL,
} from "../modules/modems/mutation-journal-state.ts";
import { initMutationRecovery } from "../modules/modems/mutation-replay.ts";
import {
	captureModemUnitLinkId,
	clearMutationRollbacks,
	registerMutationRollback,
	resetMutationCaptureDeps,
	setMutationCaptureDeps,
} from "../modules/modems/mutation-rollback.ts";
import { routerUsbSysfs } from "../modules/modems/router-subnet-recovery-device.ts";
import * as subnetVerify from "../modules/network/router-subnet-verify.ts";
import {
	getMutationBlocks,
	resetLifecycleInterlock,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	awaitRecoveryBarrier,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";

const KEY = "platform-xhci-hcd.0.auto-usb-0:1.4.1";
const CONTROLLER = "/devices/platform/xhci-hcd.0.auto/usb1";
const PRE_STATE = {
	vidPid: "2c7c:0801",
	model: "RM520N-GL",
	firmwareRevision: "RM520NGLAAR01A07M4G",
	mode: "qmi",
	ifname: "wwan0",
};
const INTERFACES = {
	qmi: [
		{
			interfaceClass: 0xff,
			interfaceSubClass: 0xff,
			interfaceProtocol: 0xff,
			driver: "qmi_wwan",
		},
	],
	mbim: [
		{
			interfaceClass: 0x02,
			interfaceSubClass: 0x0e,
			interfaceProtocol: 0x00,
			driver: "cdc_mbim",
		},
	],
};

let dir: string;
/** How often the return poll ran the operator's proof. */
let proofs = 0;

/** The modem as USB shows it: absent, or present in a mode with a serial. */
function useDevice(
	mode: "qmi" | "mbim" | "absent",
	serialNumber = "fixture-unit-a",
): void {
	const record =
		mode === "absent"
			? `P: ${CONTROLLER}\nE: SUBSYSTEM=usb\nE: DEVTYPE=usb_device\n`
			: `P: ${CONTROLLER}/1-1/1-1.4/1-1.4.1
E: SUBSYSTEM=usb
E: DEVTYPE=usb_device
E: ID_VENDOR_ID=2c7c
E: ID_MODEL_ID=0801
E: ID_PATH=${KEY}
`;
	spyOn(udev, "readUdevExportDb").mockResolvedValue(record);
	spyOn(routerUsbSysfs, "names").mockReturnValue(
		mode === "absent" ? ["usb1"] : ["usb1", "1-1.4.1"],
	);
	spyOn(routerUsbSysfs, "rootPath").mockReturnValue(`/sys${CONTROLLER}`);
	setMutationCaptureDeps({
		enumerate: () =>
			Promise.resolve(
				mode === "absent"
					? []
					: ([
							{
								vendorId: "2c7c",
								productId: "0801",
								model: PRE_STATE.model,
								firmwareRevision: PRE_STATE.firmwareRevision,
								bDeviceClass: 0,
								ifname: "wwan0",
								physicalUid: KEY,
								serialNumber,
								interfaces: INTERFACES[mode],
							},
						] as never),
			),
	});
	setMutationBlockDeps({
		listEntries: () => listMutationEntries(),
		presentStableKeys: () =>
			Promise.resolve(mode === "absent" ? new Set<string>() : new Set([KEY])),
		confirmPresent: async (key) => mode !== "absent" && key === KEY,
		retireReturned: (key) => {
			proofs++;
			return retireReturnedReplayRow(key);
		},
	});
}

/** A change cut by a power loss while it was executing. */
function inFlight(
	kind: ModemMutationKind = "modem-config",
	extra: Partial<ModemMutationEntry> = {},
): ModemMutationEntry {
	return {
		version: MODEM_MUTATION_JOURNAL_VERSION,
		stableKey: KEY,
		kind,
		state: "executing",
		attemptId: "attempt-cut",
		startedAt: 1_000,
		updatedAt: 1_000,
		preState: PRE_STATE,
		history: [
			{ state: "armed", at: 1_000 },
			{ state: "executing", at: 1_000 },
		],
		...extra,
	};
}

/** The same row after replay found the modem absent and it later returned. */
function returnedRow(
	kind: ModemMutationKind = "modem-config",
	extra: Partial<ModemMutationEntry> = {},
): ModemMutationEntry {
	const base = inFlight(kind, extra);
	return {
		...base,
		state: "failed",
		detail: "device present after recovery",
		history: [
			...base.history,
			{
				state: "device-absent-quarantine",
				at: 1_100,
				detail: REPLAY_ABSENT_DETAIL,
			},
			{ state: "failed", at: 1_200, detail: "device present after recovery" },
		],
	};
}

async function state(): Promise<ModemMutationState | undefined> {
	return (await readMutationEntry(KEY))?.state;
}

async function expectRetired(): Promise<void> {
	expect(await readdir(dir)).toEqual([]);
	expect(getMutationBlocks()).toEqual([]);
	const admission = tryAcquireModemMutation(KEY);
	expect(admission.admitted).toBe(true);
	if (admission.admitted) admission.lease.release();
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ceraui-modem-return-"));
	setMutationJournalDeps({
		fs: defaultMutationJournalFs,
		dir,
		now: () => 2_000,
	});
	clearMutationRollbacks();
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	proofs = 0;
});

afterEach(async () => {
	jest.restoreAllMocks();
	resetMutationJournalDeps();
	resetMutationCaptureDeps();
	resetMutationBlockDeps();
	clearMutationRollbacks();
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	await rm(dir, { recursive: true, force: true });
});

describe("a modem that returns after replay", () => {
	test("the same unit with its journaled state is used again", async () => {
		await commitMutationEntry(inFlight());
		useDevice("absent");
		await initMutationRecovery();
		expect(await state()).toBe("device-absent-quarantine");

		useDevice("qmi");
		await reconcileReturnedMutationBlocks();
		await expectRetired();
	});

	test.each(["qmi", "mbim"] as const)(
		"after an unidentified occupant, the original returns in %s mode",
		async (mode) => {
			useDevice("qmi");
			const unitLinkId = await captureModemUnitLinkId(KEY);
			expect(unitLinkId).toBeDefined();
			await commitMutationEntry(inFlight("usb-mode", { unitLinkId }));
			useDevice("qmi", "");
			let now = 0;
			await initMutationRecovery({
				now: () => now,
				sleep: async (ms) => {
					now += ms;
				},
			});
			await awaitRecoveryBarrier();
			expect(await state()).toBe("device-absent-quarantine");
			useDevice(mode);
			await reconcileReturnedMutationBlocks();
			if (mode === "qmi") await expectRetired();
			else expect(await state()).toBe("failed");
		},
	);

	test("a later boot still retires a row that reached failed before the fix", async () => {
		await commitMutationEntry(returnedRow());
		useDevice("qmi");
		await initMutationRecovery();
		expect(await state()).toBe("failed");
		await reconcileReturnedMutationBlocks();
		await expectRetired();
	});

	test("a different state stays blocked and is not proven again each poll", async () => {
		await commitMutationEntry(inFlight());
		useDevice("absent");
		await initMutationRecovery();
		useDevice("mbim");
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");
		expect(getMutationBlocks()).toContainEqual(
			expect.objectContaining({ stableKey: KEY }),
		);
		expect(proofs).toBe(1);
		await reconcileReturnedMutationBlocks();
		expect(proofs).toBe(1);
		expect(await state()).toBe("failed");
	});

	test("a different unit at the port is refused", async () => {
		useDevice("qmi", "fixture-unit-a");
		const unitLinkId = await captureModemUnitLinkId(KEY);
		expect(unitLinkId).toBeDefined();
		await commitMutationEntry(returnedRow("modem-config", { unitLinkId }));
		await initMutationRecovery();
		useDevice("qmi", "fixture-unit-b");
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");
		// The refusal holds while that unit stays; the original is asked again.
		useDevice("absent");
		await reconcileReturnedMutationBlocks();
		useDevice("qmi", "fixture-unit-a");
		await reconcileReturnedMutationBlocks();
		await expectRetired();

		// A different unit after replay's quarantine never even leaves it.
		await rm(dir, { recursive: true, force: true });
		dir = await mkdtemp(join(tmpdir(), "ceraui-modem-return-"));
		setMutationJournalDeps({
			fs: defaultMutationJournalFs,
			dir,
			now: () => 2_000,
		});
		await commitMutationEntry(inFlight("modem-config", { unitLinkId }));
		useDevice("absent");
		await initMutationRecovery();
		useDevice("qmi", "fixture-unit-b");
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("device-absent-quarantine");
		useDevice("qmi", "fixture-unit-a");
		await reconcileReturnedMutationBlocks();
		await expectRetired();
	});

	test("a device number that cannot be read is retried, not refused", async () => {
		// The unit's serial is read from sysfs and tied to this lifetime by the
		// kernel's device number. A read of that number can fail on its own.
		let devnum: string | undefined = "7";
		const useSysfsUnit = () => {
			useDevice("qmi");
			setMutationCaptureDeps({
				enumerate: () =>
					Promise.resolve([
						{
							vendorId: "2c7c",
							productId: "0801",
							model: PRE_STATE.model,
							firmwareRevision: PRE_STATE.firmwareRevision,
							bDeviceClass: 0,
							ifname: "wwan0",
							physicalUid: KEY,
							sysfsPath: `/sys${CONTROLLER}/1-1/1-1.4/1-1.4.1`,
							udevProperties: { DEVNUM: "7" },
							interfaces: INTERFACES.qmi,
						},
					] as never),
				readSerial: async () => "fixture-unit-a",
				readDevnum: async () => devnum,
			});
		};
		useSysfsUnit();
		const unitLinkId = await captureModemUnitLinkId(KEY);
		expect(unitLinkId).toBeDefined();
		await commitMutationEntry(returnedRow("modem-config", { unitLinkId }));
		await initMutationRecovery();

		devnum = undefined;
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");
		expect(proofs).toBe(1);

		// The next poll reads it again and proves the same unit.
		devnum = "7";
		await reconcileReturnedMutationBlocks();
		expect(proofs).toBe(2);
		await expectRetired();
	});

	test("a unit never proven when the change began is refused", async () => {
		await commitMutationEntry(
			returnedRow("modem-config", { unitUnproven: true }),
		);
		useDevice("qmi");
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");
	});

	test("an eSIM change is refused", async () => {
		await commitMutationEntry(returnedRow("esim"));
		useDevice("qmi");
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");
	});

	test("router-subnet uses its own record check, never under a live stream", async () => {
		await commitMutationEntry(returnedRow("router-subnet"));
		useDevice("qmi");
		await initMutationRecovery();
		let startDuringCheck: boolean | undefined;
		const verify = spyOn(subnetVerify, "verifyRouterSubnet").mockImplementation(
			async () => {
				// No stream may be admitted while the router is being asked.
				const start = tryAcquireLifecycle("streaming");
				startDuringCheck = start.admitted;
				if (start.admitted) start.lease.release();
				return { isCurrent: () => true } as never;
			},
		);
		const stream = tryAcquireLifecycle("streaming");
		expect(stream.admitted).toBe(true);
		try {
			await reconcileReturnedMutationBlocks();
			expect(verify).not.toHaveBeenCalled();
			expect(await state()).toBe("failed");
		} finally {
			if (stream.admitted) stream.lease.release();
		}
		await reconcileReturnedMutationBlocks();
		expect(verify).toHaveBeenCalledTimes(1);
		expect(startDuringCheck).toBe(false);
		await expectRetired();
	});

	test("a journal write during the proof is retried at the next poll", async () => {
		await commitMutationEntry(returnedRow("router-subnet"));
		useDevice("qmi");
		await initMutationRecovery();
		let calls = 0;
		spyOn(subnetVerify, "verifyRouterSubnet").mockImplementation(async () => {
			calls++;
			if (calls === 1) await withMutationJournalChange(async () => {});
			return { isCurrent: () => true } as never;
		});
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");
		await reconcileReturnedMutationBlocks();
		expect(calls).toBe(2);
		await expectRetired();
	});

	test("a row whose rollback already failed is never retired automatically", async () => {
		const base = inFlight("usb-mode");
		await commitMutationEntry({
			...base,
			state: "failed",
			detail: "rollback did not restore the journaled pre-state",
			history: [
				...base.history,
				{
					state: "failed",
					at: 1_100,
					detail: "rollback did not restore the journaled pre-state",
				},
			],
		});
		useDevice("qmi");
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");
	});
});

describe("a second power cut during the retirement", () => {
	test("after the return was journaled, the next boot's poll retires it", async () => {
		await commitMutationEntry(inFlight());
		useDevice("absent");
		await initMutationRecovery();
		// The cut lands after `failed` is on disk and before the proof.
		useDevice("qmi");
		setMutationBlockDeps({
			listEntries: () => listMutationEntries(),
			presentStableKeys: async () => new Set([KEY]),
			confirmPresent: async () => true,
			retireReturned: async () => {
				throw new Error("power cut");
			},
		});
		await reconcileReturnedMutationBlocks();
		expect(await state()).toBe("failed");

		resetMutationBlockDeps();
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		useDevice("qmi");
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		await expectRetired();
	});

	test("after acknowledged was journaled, replay resumes the archive", async () => {
		const row = returnedRow();
		await commitMutationEntry({
			...row,
			state: "acknowledged",
			acknowledgedMode: "verified-rollback",
			history: [...row.history, { state: "acknowledged", at: 1_300 }],
		});
		useDevice("qmi");
		await initMutationRecovery();
		await expectRetired();
	});
});

describe("a modem back before the next replay", () => {
	function quarantined(kind: ModemMutationKind): ModemMutationEntry {
		const base = inFlight(kind);
		return {
			...base,
			state: "device-absent-quarantine",
			detail: REPLAY_ABSENT_DETAIL,
			history: [
				...base.history,
				{
					state: "device-absent-quarantine",
					at: 1_100,
					detail: REPLAY_ABSENT_DETAIL,
				},
			],
		};
	}

	function countRollbacks(
		kind: ModemMutationKind,
		outcome: "restored" | "failed" = "restored",
	): () => number {
		let rollbacks = 0;
		registerMutationRollback(kind, {
			rollback: async () => {
				rollbacks++;
				return outcome;
			},
		});
		return () => rollbacks;
	}

	test("an equal state is retired by the poll without touching the modem", async () => {
		const rollbacks = countRollbacks("usb-mode");
		await commitMutationEntry(quarantined("usb-mode"));
		useDevice("qmi");
		await initMutationRecovery();
		expect(await state()).toBe("failed");
		await reconcileReturnedMutationBlocks();
		expect(rollbacks()).toBe(0);
		await expectRetired();
	});

	test("a different state stays blocked and replay never runs the rollback", async () => {
		const rollbacks = countRollbacks("usb-mode");
		await commitMutationEntry(quarantined("usb-mode"));
		useDevice("mbim");
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		expect(rollbacks()).toBe(0);
		expect(await state()).toBe("failed");
	});

	test("eSIM and router-subnet rows are not retired on matching descriptors", async () => {
		const esim = countRollbacks("esim");
		await commitMutationEntry(quarantined("esim"));
		useDevice("qmi");
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		expect(esim()).toBe(0);
		expect(await state()).toBe("failed");

		await rm(dir, { recursive: true, force: true });
		dir = await mkdtemp(join(tmpdir(), "ceraui-modem-return-"));
		setMutationJournalDeps({
			fs: defaultMutationJournalFs,
			dir,
			now: () => 2_000,
		});
		const router = countRollbacks("router-subnet");
		spyOn(subnetVerify, "verifyRouterSubnet").mockResolvedValue({
			isCurrent: () => false,
		} as never);
		await commitMutationEntry(quarantined("router-subnet"));
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		await initMutationRecovery();
		await reconcileReturnedMutationBlocks();
		expect(router()).toBe(0);
		expect(await state()).toBe("failed");
	});
});

describe("owesReplayRollback", () => {
	const row = returnedRow();

	test("holds through further absences and returns", () => {
		expect(owesReplayRollback(row)).toBe(true);
		const again = {
			...row,
			history: [
				...row.history,
				{
					state: "device-absent-quarantine" as const,
					at: 1_300,
					detail: "device absent at acknowledgement",
				},
				{
					state: "failed" as const,
					at: 1_400,
					detail: "device present after recovery",
				},
			],
		};
		expect(owesReplayRollback(again)).toBe(true);
	});

	test("ends with any other verdict, a decommission or a lost history", () => {
		expect(
			owesReplayRollback({
				...row,
				history: [
					...row.history,
					{ state: "device-absent-quarantine", at: 1_300 },
					{ state: "decommissioned", at: 1_400 },
				],
				state: "decommissioned",
			}),
		).toBe(false);
		expect(
			owesReplayRollback({
				...row,
				history: [
					...row.history.slice(0, -1),
					{
						state: "failed",
						at: 1_200,
						detail: "rollback did not restore the journaled pre-state",
					},
				],
			}),
		).toBe(false);
		expect(owesReplayRollback({ ...row, history: row.history.slice(2) })).toBe(
			false,
		);
		expect(
			owesReplayRollback({
				...row,
				history: [
					{ state: "executing", at: 1_000 },
					{
						state: "device-absent-quarantine",
						at: 1_100,
						detail: "device absent at acknowledgement",
					},
					{
						state: "failed",
						at: 1_200,
						detail: "device present after recovery",
					},
				],
			}),
		).toBe(false);
	});
});
