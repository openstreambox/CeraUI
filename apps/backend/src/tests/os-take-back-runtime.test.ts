import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceEvent } from "@ceraui/rpc/schemas";
import {
	resetEventEmitterForTest,
	setEventSink,
} from "../modules/events/emit.ts";
import {
	type OsStageReceipt,
	readManifestSerial,
	readStagedReceipt,
	readStagedReceiptEvidence,
} from "../modules/system/update-orchestrator/os-agent.ts";
import { retireStagedReceipt } from "../modules/system/update-orchestrator/os-staged-receipt-retirement.ts";
import {
	clearOsTakeBack,
	OS_STAGED_WAIT_MS,
	type OsTakeBackRecord,
	readOsTakeBack,
	recordOsTakeBack,
	rewindManifestSerial,
} from "../modules/system/update-orchestrator/os-take-back.ts";
import {
	admitAndPrepareStreamStart,
	getOrchestratorState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorStateForTest,
	takeBackStagedOsNow,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	initialOrchestratorState,
	type OrchestratorPhase,
} from "../modules/system/update-orchestrator/types.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";
import { candidate, setup } from "./helpers/os-agent-runtime-harness.ts";

useSessionOwnerForFile();

const BOOT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const staged: OsStageReceipt = {
	schema: 1,
	version: candidate.version,
	channel: candidate.channel,
	stagedAt: 1_000,
	bootId: BOOT,
	installedImage: {
		slot: "rootfs.1",
		bundleHash: "a".repeat(64),
		checksum: "b".repeat(64),
		installedAt: "2026-09-30T08:38:53Z",
		installedCount: 4,
	},
};
const timedNotice = `update:os-taken-back:${staged.version}:${staged.stagedAt}`;

let dir = "";
let disarms = 0;
let arms: boolean[] = [];
let cancelled = false;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ceraui-os-take-back-"));
	disarms = 0;
	arms = [];
	cancelled = false;
	resetOrchestratorRuntimeForTest();
	writeFileSync(join(dir, "os-staged.json"), JSON.stringify(staged));
	writeFileSync(
		join(dir, `manifest-serial.${candidate.channel}`),
		`${candidate.serial}\n`,
	);
});

afterEach(() => {
	resetEventEmitterForTest();
	resetOrchestratorRuntimeForTest();
	notificationRemove(timedNotice);
	rmSync(dir, { recursive: true, force: true });
});

function waiting(
	phase: OrchestratorPhase,
	overrides: Parameters<typeof setup>[0] = {},
) {
	const harness = setup({
		now: () => staged.stagedAt + 60_000,
		readStagedActivation: async () => (cancelled ? "taken-back" : "pending"),
		supportsOsTakeBack: async () => true,
		inspectOsOperation: async () => "idle",
		readBootId: async () => BOOT,
		armOs: async (now) => {
			arms.push(now);
		},
		disarmOs: async () => {
			disarms += 1;
			cancelled = true;
		},
		readOsReceipt: () => readStagedReceipt(dir),
		readOsReceiptEvidence: () => readStagedReceiptEvidence(dir),
		retireOsReceipt: (judged) => retireStagedReceipt(judged, dir),
		readOsTakeBack: () => readOsTakeBack(dir),
		recordOsTakeBack: (record) => recordOsTakeBack(record, dir),
		clearOsTakeBack: () => clearOsTakeBack(dir),
		readOsSerial: (channel) => readManifestSerial(channel, dir),
		rewindOsSerial: (record) =>
			rewindManifestSerial(
				record,
				() => readManifestSerial(record.channel, dir),
				dir,
			),
		...overrides,
	});
	setOrchestratorStateForTest({ ...initialOrchestratorState(0), phase });
	return harness;
}

const receiptPresent = () => existsSync(join(dir, "os-staged.json"));
const serial = () => readManifestSerial(candidate.channel, dir);

describe("owner take-back of a waiting system image", () => {
	test("an older image keeps its normal arm path and writes no take-back intent", async () => {
		waiting("os-staged", {
			now: () => staged.stagedAt + OS_STAGED_WAIT_MS,
			supportsOsTakeBack: async () => false,
		});
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "not_available",
		});
		await runOrchestratorTick();
		expect(arms).toEqual([false]);
		expect(disarms).toBe(0);
		expect(await readOsTakeBack(dir)).toBeUndefined();
	});

	test("a busy RAUC installer leaves no write-ahead take-back intent", async () => {
		waiting("os-activation-armed", {
			inspectOsOperation: async () => "running",
		});
		expect(await takeBackStagedOsNow()).toMatchObject({
			takenBack: false,
			reason: "busy",
		});
		expect(await readOsTakeBack(dir)).toBeUndefined();
		expect(disarms).toBe(0);
	});

	test("a receipt without install identity writes the observed install into the intent", async () => {
		const { installedImage: _installedImage, ...olderReceipt } = staged;
		writeFileSync(join(dir, "os-staged.json"), JSON.stringify(olderReceipt));
		waiting("os-activation-armed", {
			readWaitingOsInstall: async () => "rootfs.1 2026-09-30T08:38:53Z 4",
		});
		expect(await takeBackStagedOsNow()).toMatchObject({ takenBack: true });
		expect(await readOsTakeBack(dir)).toMatchObject({
			installKey: "rootfs.1 2026-09-30T08:38:53Z 4",
			confirmed: true,
		});
	});
	for (const phase of ["os-staged", "os-activation-armed"] as const) {
		test(`from ${phase} it disarms, retires the receipt and rewinds the serial`, async () => {
			waiting(phase);
			expect(await takeBackStagedOsNow()).toEqual({
				takenBack: true,
				version: staged.version,
			});
			expect(disarms).toBe(1);
			expect(receiptPresent()).toBe(false);
			expect(await serial()).toBe(candidate.serial - 1);
			expect(getOrchestratorState().phase).toBe("idle");
			expect(await readOsTakeBack(dir)).toMatchObject({
				origin: "owner",
				serial: candidate.serial,
				version: staged.version,
			});
			// The owner asked for it, so no notice repeats it back.
			expect(notificationExists(timedNotice)).toBeUndefined();
		});
	}

	test("is not refused while a stream is live", async () => {
		waiting("os-activation-armed", { isStreamLive: () => true });
		expect(await takeBackStagedOsNow()).toMatchObject({ takenBack: true });
		expect(getOrchestratorState().phase).toBe("idle");
	});

	test("refuses once RAUC has already selected the other slot", async () => {
		waiting("os-activation-armed", {
			readStagedActivation: async () => "consumed",
		});
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "activation_selected",
		});
		expect(disarms).toBe(0);
		expect(receiptPresent()).toBe(true);
		expect(await serial()).toBe(candidate.serial);
		expect(await readOsTakeBack(dir)).toBeUndefined();
		expect(getOrchestratorState().phase).toBe("os-activation-armed");
	});

	test("refuses when nothing is waiting", async () => {
		waiting("idle");
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "not_available",
		});
		expect(disarms).toBe(0);
	});

	test("never touches a receipt from an earlier boot", async () => {
		waiting("os-activation-armed", {
			readBootId: async () => "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		});
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "busy",
		});
		expect(disarms).toBe(0);
		expect(receiptPresent()).toBe(true);
	});

	test("the automatic path leaves the taken-back image alone and Install asks again", async () => {
		const { stages } = waiting("os-activation-armed");
		await takeBackStagedOsNow();
		await runOrchestratorTick();
		expect(stages()).toBe(0);
		expect(getOrchestratorState().phase).not.toBe("os-staged");
		expect(await installUpdatesNow()).toEqual({ started: true });
		expect(stages()).toBe(1);
	});

	test("an interrupted take-back finishes on the next pass instead of arming", async () => {
		let failDisarm = true;
		waiting("os-staged", {
			disarmOs: async () => {
				disarms += 1;
				if (failDisarm) throw new Error("disarm unit failed");
				cancelled = true;
			},
		});
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "busy",
		});
		expect(receiptPresent()).toBe(true);
		expect(await readOsTakeBack(dir)).toMatchObject({ origin: "owner" });
		failDisarm = false;
		await runOrchestratorTick();
		expect(arms).toEqual([]);
		expect(disarms).toBe(2);
		expect(receiptPresent()).toBe(false);
		expect(await serial()).toBe(candidate.serial - 1);
		expect(getOrchestratorState().phase).toBe("idle");
	});
});

describe("take-back against a moving activation", () => {
	test("recovers a committed cancellation when a replacement arrives before receipt retirement", async () => {
		recordOsTakeBack(
			{
				schema: 1,
				channel: staged.channel,
				version: staged.version,
				stagedAt: staged.stagedAt,
				serial: candidate.serial,
				origin: "owner",
			},
			dir,
		);
		waiting("os-activation-armed", {
			readActivationCancellation: async () =>
				"rootfs.1 2026-09-30T08:38:53Z 4\n",
			disarmOs: async () => {
				throw new Error("a replacement is pending");
			},
		});
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("idle");
		expect(receiptPresent()).toBe(false);
		expect(await serial()).toBe(candidate.serial - 1);
	});
	test("recovers after retirement even if a different install is pending", async () => {
		let cutAfterRetirement = true;
		let replaced = false;
		waiting("os-activation-armed", {
			readStagedActivation: async () =>
				cancelled && !replaced ? "taken-back" : "pending",
			retireOsReceipt: (receipt) => {
				const retired = retireStagedReceipt(receipt, dir);
				if (cutAfterRetirement) throw new Error("interrupted after retirement");
				return retired;
			},
		});
		expect(await takeBackStagedOsNow()).toMatchObject({ takenBack: false });
		expect(receiptPresent()).toBe(false);
		cutAfterRetirement = false;
		replaced = true;
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("idle");
		expect(disarms).toBe(1);
		expect(await serial()).toBe(candidate.serial - 1);
	});
	test("a settled unit without a matching cancellation preserves the receipt", async () => {
		waiting("os-activation-armed", {
			readStagedActivation: async () => "pending",
		});
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "busy",
		});
		expect(disarms).toBe(1);
		expect(receiptPresent()).toBe(true);
		expect(await serial()).toBe(candidate.serial);
	});

	test("after the tick has armed the image, take-back disarms it", async () => {
		waiting("os-staged");
		await runOrchestratorTick();
		expect(arms).toEqual([false]);
		expect(getOrchestratorState().phase).toBe("os-activation-armed");
		expect(await takeBackStagedOsNow()).toMatchObject({ takenBack: true });
		expect(disarms).toBe(1);
		expect(receiptPresent()).toBe(false);
		expect(getOrchestratorState().phase).toBe("idle");
	});

	test("a recorded take-back is dropped, not finished, once RAUC selected the image", async () => {
		let activation: "pending" | "consumed" = "pending";
		waiting("os-activation-armed", {
			readStagedActivation: async () => activation,
			disarmOs: async () => {
				disarms += 1;
				throw new Error("disarm unit failed");
			},
		});
		expect(await takeBackStagedOsNow()).toMatchObject({ reason: "busy" });
		expect(await readOsTakeBack(dir)).toMatchObject({ origin: "owner" });
		activation = "consumed";
		await runOrchestratorTick();
		expect(disarms).toBe(1);
		expect(receiptPresent()).toBe(true);
		expect(await serial()).toBe(candidate.serial);
		expect(await readOsTakeBack(dir)).toBeUndefined();
		expect(getOrchestratorState().phase).toBe("os-activation-armed");
	});

	test("from os-staged, a dropped take-back after the restart goes on to verify, not to arm", async () => {
		let boot = BOOT;
		let booted = "2026.9.0";
		waiting("os-staged", {
			readBootId: async () => boot,
			readBootedVersion: async () => booted,
			disarmOs: async () => {
				disarms += 1;
				throw new Error("disarm unit failed");
			},
		});
		expect(await takeBackStagedOsNow()).toMatchObject({ reason: "busy" });
		boot = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		booted = staged.version;
		await runOrchestratorTick();
		expect(await readOsTakeBack(dir)).toBeUndefined();
		expect(arms).toEqual([]);
		expect(["os-staged", "os-activation-armed"]).not.toContain(
			getOrchestratorState().phase,
		);
	});

	test("a recorded take-back is dropped once the staged image is running", async () => {
		let booted = "2026.9.0";
		waiting("os-activation-armed", {
			readBootedVersion: async () => booted,
			disarmOs: async () => {
				disarms += 1;
				throw new Error("disarm unit failed");
			},
		});
		expect(await takeBackStagedOsNow()).toMatchObject({ reason: "busy" });
		booted = staged.version;
		await runOrchestratorTick();
		expect(disarms).toBe(1);
		expect(await serial()).toBe(candidate.serial);
		expect(await readOsTakeBack(dir)).toBeUndefined();
	});

	test("a selection that lands during the disarm keeps the receipt", async () => {
		let activation: "pending" | "consumed" = "pending";
		waiting("os-activation-armed", {
			readStagedActivation: async () => activation,
			disarmOs: async () => {
				disarms += 1;
				activation = "consumed";
				throw new Error("selection won the helper lock");
			},
		});
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "activation_selected",
		});
		expect(receiptPresent()).toBe(true);
		expect(await serial()).toBe(candidate.serial);
		expect(await readOsTakeBack(dir)).toBeUndefined();
		expect(getOrchestratorState().phase).toBe("os-activation-armed");
	});

	test("CONTROL held elsewhere answers busy", async () => {
		waiting("os-activation-armed", {
			acquireOsStageControl: async () => {
				throw new Error("os_update_lock_held");
			},
		});
		expect(await takeBackStagedOsNow()).toEqual({
			takenBack: false,
			reason: "busy",
		});
		expect(disarms).toBe(0);
		expect(receiptPresent()).toBe(true);
	});

	test("the owner's take-back is recorded in the event history", async () => {
		const pushed: DeviceEvent[] = [];
		resetEventEmitterForTest({
			now: () => 10_000,
			bootId: () => "66d8d1808694489b8c3a3fb4795cab24",
			readEvents: () => [],
			appendEvent: () => true,
			tailSeq: () => 0,
			log: () => {},
		});
		setEventSink((event) => pushed.push(event));
		waiting("os-activation-armed");
		await takeBackStagedOsNow();
		expect(pushed.map((event) => event.code)).toContain("update_os_taken_back");
		expect(notificationExists(timedNotice)).toBeUndefined();
	});
});

describe("seven-day wait bound", () => {
	const due = staged.stagedAt + OS_STAGED_WAIT_MS;

	test("an image still waiting at day seven is taken back, never forced", async () => {
		waiting("os-activation-armed", { now: () => due });
		await runOrchestratorTick();
		expect(arms).toEqual([]);
		expect(disarms).toBe(1);
		expect(receiptPresent()).toBe(false);
		expect(await serial()).toBe(candidate.serial - 1);
		expect(getOrchestratorState().phase).toBe("idle");
		expect(notificationExists(timedNotice)).toMatchObject({
			key: "notifications.updateSystemTakenBack",
			type: "info",
		});
	});

	test("Start stays allowed through and after the timed take-back", async () => {
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		waiting("os-activation-armed", {
			now: () => due,
			disarmOs: async () => {
				disarms += 1;
				entered.resolve();
				await finish.promise;
				cancelled = true;
			},
		});
		const tick = runOrchestratorTick();
		await entered.promise;
		const during = await admitAndPrepareStreamStart();
		finish.resolve();
		await tick;
		const after = await admitAndPrepareStreamStart();
		expect(during).toMatchObject({ allowed: true });
		expect(after).toMatchObject({ allowed: true });
	});

	test("the bound holds while arming keeps failing", async () => {
		waiting("os-staged", {
			now: () => due,
			armOs: async (now) => {
				arms.push(now);
				throw new Error("arm unit failed");
			},
		});
		await runOrchestratorTick();
		expect(arms).toEqual([]);
		expect(disarms).toBe(1);
		expect(receiptPresent()).toBe(false);
		expect(getOrchestratorState().phase).toBe("idle");
	});

	test("one minute short of seven days the image keeps waiting", async () => {
		waiting("os-activation-armed", { now: () => due - 60_000 });
		await runOrchestratorTick();
		expect(arms).toEqual([]);
		expect(disarms).toBe(0);
		expect(receiptPresent()).toBe(true);
		expect(getOrchestratorState().phase).toBe("os-activation-armed");
	});

	test("an activation an older backend already forced stays for the restart", async () => {
		waiting("os-activation-armed", {
			now: () => due,
			readStagedActivation: async () => "consumed",
		});
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(arms).toEqual([]);
		expect(disarms).toBe(0);
		expect(receiptPresent()).toBe(true);
		expect(getOrchestratorState().phase).toBe("os-activation-armed");
	});
});

describe("take-back record files", () => {
	const record: OsTakeBackRecord = {
		schema: 1,
		channel: candidate.channel,
		version: staged.version,
		stagedAt: staged.stagedAt,
		serial: candidate.serial,
		origin: "owner",
	};

	test("the serial moves back by one only from the taken-back serial", async () => {
		await rewindManifestSerial(record, serial, dir);
		expect(await serial()).toBe(candidate.serial - 1);
		// A second pass, or a newer image already committed, leaves it alone.
		await rewindManifestSerial(record, serial, dir);
		expect(await serial()).toBe(candidate.serial - 1);
		writeFileSync(
			join(dir, `manifest-serial.${candidate.channel}`),
			`${candidate.serial + 1}\n`,
		);
		await rewindManifestSerial(record, serial, dir);
		expect(await serial()).toBe(candidate.serial + 1);
	});

	test("a malformed record is refused, not trusted", async () => {
		writeFileSync(join(dir, "os-taken-back.json"), '{"schema":1}');
		await expect(readOsTakeBack(dir)).rejects.toThrow();
	});
});
