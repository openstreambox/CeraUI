/**
 * A settled `unsafe` OS record (a dropped streaming download the device could
 * not prove harmless when it ended) is re-proven without a person. While it
 * waits, SSH start and streaming are never refused for it, and a restart or
 * power off is admitted only on a fresh read showing no writer left and the
 * booted slot as RAUC's next boot. Records whose other slot might boot
 * something half-written stay `unsafe`, and the check press says so instead
 * of a bare "busy".
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { logger } from "../helpers/logger.ts";
import { getConfig, setConfigFilePath } from "../modules/config.ts";
import { appendBoot } from "../modules/events/store.ts";
import { createSeenCidStore } from "../modules/remote-control/command-idempotency.ts";
import { routeCommand } from "../modules/remote-control/command-router.ts";
import { buildControlContext } from "../modules/remote-control/control-context.ts";
import type { Command, Result } from "../modules/remote-control/protocol.ts";
import { resetSelfFencingState } from "../modules/remote-control/self-fencing.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import {
	requestCompletionReboot,
	resetCompletionRebootForTest,
} from "../modules/system/deferred-completion-reboot.ts";
import { resetDisruptiveActionReservationForTest } from "../modules/system/disruptive-action-reservation.ts";
import { getDisruptiveActionDecision } from "../modules/system/disruptive-action-runtime.ts";
import { setDisruptiveRetryClockForTest } from "../modules/system/disruptive-retry.ts";
import {
	resetSshServiceRunner,
	setSshServiceRunner,
	setSshStatusDepsForTest,
} from "../modules/system/ssh.ts";
import type { OsAttemptIntentStore } from "../modules/system/update-orchestrator/os-attempt-intent-store.ts";
import type { OsAttemptOrigin } from "../modules/system/update-orchestrator/os-attempt-origin.ts";
import { OsStageError } from "../modules/system/update-orchestrator/os-stage-error.ts";
import { defaultRaucObservationDeps } from "../modules/system/update-orchestrator/os-stage-observation.ts";
import {
	type OsRecordedBoot,
	type OsStageUnsafeEvidence,
	osStageUnsafeRecordBlocker,
	osUnsafeEvidenceConsistent,
} from "../modules/system/update-orchestrator/os-stage-retry.ts";
import { reconcileOsStageStartup } from "../modules/system/update-orchestrator/os-stage-startup.ts";
import {
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	type OrchestratorRuntimeDeps,
	readUnsafeRecordPowerEvidence,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import type { RootSlotStatus } from "../modules/system/update-orchestrator/slot-status.ts";
import {
	initialOrchestratorState,
	type OrchestratorState,
} from "../modules/system/update-orchestrator/types.ts";
import {
	getPersistentNotifications,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import {
	poweroffProcedure,
	rebootProcedure,
	resetPowerCommandRunner,
	setPowerCommandRunner,
	sshStartProcedure,
} from "../rpc/procedures/system.procedure.ts";
import { streamRpcFixture } from "./helpers/os-attempt-intent-stream-rpc.ts";
import {
	deps,
	dirs,
	tempDir,
	writerObservation,
} from "./helpers/os-recovery-resume-harness.ts";
import {
	BOOT_ID,
	type Evidence,
	manifest,
	NOW,
	unsafeRecord,
} from "./helpers/os-recovery-resume-inputs.ts";
import { rockHelperFixture } from "./helpers/os-stage-rock-helper-fixture.ts";
import { acquireTestOsStageControl } from "./helpers/os-stage-test-control.ts";

const CANDIDATE = manifest.version;
const ATTEMPT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** What the attempt recorded right before RAUC could touch rootfs.1. */
const ORIGIN: OsAttemptOrigin = {
	schema: 1,
	attemptId: ATTEMPT_ID,
	bootId: "before-the-download-boot",
	bootedSlot: "rootfs.0",
	targetSlot: "rootfs.1",
};

/** The device's boot log: the attempt's boot on A, then this boot on A. */
const RECORDED_BOOTS = [
	{ bootId: ORIGIN.bootId, bootname: "A" },
	{ bootId: BOOT_ID, bootname: "A" },
] as const;
const readRecordedBoots = () => RECORDED_BOOTS;

function slots(
	other: Partial<RootSlotStatus>,
	booted: Partial<RootSlotStatus> = {},
): readonly RootSlotStatus[] {
	return [
		{
			name: "rootfs.0",
			bootname: "A",
			state: "booted",
			bootStatus: "good",
			version: "2026.9.0",
			lastSyncedAt: null,
			primary: true,
			...booted,
		},
		{
			name: "rootfs.1",
			bootname: "B",
			state: "inactive",
			bootStatus: "good",
			version: "2026.9.0",
			lastSyncedAt: null,
			primary: false,
			...other,
		},
	];
}

/** Both slots good, the booted one primary, the other on the old image. */
const PROVABLE = slots({});
/** RAUC marked the target bad before writing; the booted slot stays primary. */
const WRITTEN_BAD = slots({ bootStatus: "bad", version: null });
/** The other slot is RAUC's boot primary: the next boot would take it. */
const OTHER_NEXT_BOOT = slots({ primary: true }, { primary: false });
/** Restarted into the slot the attempt wrote (A booted, B written, now B). */
const BOOTED_FROM_TARGET: readonly RootSlotStatus[] = [
	{
		name: "rootfs.0",
		bootname: "A",
		state: "inactive",
		bootStatus: "good",
		version: "2026.9.0",
		lastSyncedAt: null,
		primary: false,
	},
	{
		name: "rootfs.1",
		bootname: "B",
		state: "booted",
		bootStatus: "good",
		version: "2026.9.0",
		lastSyncedAt: null,
		primary: true,
	},
];

/** `attemptId: null` builds a record from before attempts were identified. */
function unsafeState(attemptId: string | null) {
	const record = unsafeRecord();
	return {
		...initialOrchestratorState(0),
		phase: "failed",
		failureReason: "rauc_recovery_unproven",
		osStageRecovery: attemptId === null ? record : { ...record, attemptId },
	} satisfies OrchestratorState;
}

/** A record written by an attempt that recorded its origin. */
const UNSAFE: OrchestratorState = unsafeState(ATTEMPT_ID);
/** A record from a build that did not record the origin yet. */
const LEGACY_UNSAFE: OrchestratorState = unsafeState(null);

function quiet(
	rootSlots: readonly RootSlotStatus[],
	extra: Partial<Evidence> = {},
): Evidence {
	return {
		operation: "idle",
		quiescent: true,
		slots: rootSlots,
		receipt: false,
		armed: false,
		origin: ORIGIN,
		...extra,
	};
}

/** Unit evidence: RAUC's snapshot and the slot document describe `rootSlots`. */
function settled(
	rootSlots: readonly RootSlotStatus[] = PROVABLE,
	overrides: Partial<OsStageUnsafeEvidence> = {},
	snapshot: Partial<Evidence> = {},
): OsStageUnsafeEvidence {
	const writer = writerObservation(quiet(rootSlots, snapshot));
	if (writer.kind !== "quiet") throw new Error("fixture is not quiet");
	return {
		snapshot: writer.snapshot,
		rootSlots,
		stagedReceiptPresent: false,
		activationArmed: false,
		intentPresent: false,
		origin: ORIGIN,
		recordedBoots: RECORDED_BOOTS,
		...overrides,
	};
}

const RECORD = { attemptId: ATTEMPT_ID };

describe("osStageUnsafeRecordBlocker", () => {
	test("proves a good, non-primary other slot on a known older version", () => {
		expect(osStageUnsafeRecordBlocker(settled(), RECORD, CANDIDATE)).toBeNull();
	});

	test("proves the layout RAUC leaves once it began writing (other slot bad)", () => {
		expect(
			osStageUnsafeRecordBlocker(settled(WRITTEN_BAD), RECORD, CANDIDATE),
		).toBeNull();
	});

	test("names the first fact that keeps the record", () => {
		const cases: [OsStageUnsafeEvidence, { attemptId?: string }, string][] = [
			[settled(PROVABLE, { intentPresent: true }), RECORD, "attempt-intent"],
			[
				settled(PROVABLE, { stagedReceiptPresent: true }),
				RECORD,
				"staged-receipt",
			],
			[
				settled(PROVABLE, { activationArmed: true }),
				RECORD,
				"activation-armed",
			],
			[settled(PROVABLE, {}, { armed: true }), RECORD, "activation-armed"],
			[
				settled(PROVABLE, {}, { bootedHealthy: false }),
				RECORD,
				"boot-unproven",
			],
			[settled(OTHER_NEXT_BOOT), RECORD, "other-slot-next-boot"],
			// A bad other slot that is still primary would be tried next boot.
			[
				settled(
					slots({ bootStatus: "bad", primary: true }, { primary: false }),
				),
				RECORD,
				"other-slot-next-boot",
			],
			[
				settled(slots({ primary: null }, { primary: null })),
				RECORD,
				"other-slot-next-boot",
			],
			[settled(PROVABLE, { origin: null }), RECORD, "origin-unknown"],
			[settled(PROVABLE, { origin: "unreadable" }), RECORD, "origin-unknown"],
			[settled(PROVABLE), {}, "origin-unknown"],
			[
				settled(PROVABLE),
				{ attemptId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
				"origin-unknown",
			],
			[settled(BOOTED_FROM_TARGET), RECORD, "booted-slot-changed"],
			[
				settled(PROVABLE, { rootSlots: PROVABLE.slice(0, 1) }),
				RECORD,
				"slots-unexpected",
			],
			[settled(slots({}, { bootStatus: "bad" })), RECORD, "slots-unexpected"],
			[settled(slots({ state: "active" })), RECORD, "slots-unexpected"],
			[settled(slots({ bootStatus: "unknown" })), RECORD, "slots-unexpected"],
			// A good other slot with no version says nothing about what it holds.
			[settled(slots({ version: null })), RECORD, "slots-unexpected"],
			[settled(slots({ version: "" })), RECORD, "slots-unexpected"],
			[
				settled(slots({ version: CANDIDATE })),
				RECORD,
				"other-slot-holds-candidate",
			],
		];
		for (const [evidence, record, blocker] of cases)
			expect(osStageUnsafeRecordBlocker(evidence, record, CANDIDATE)).toBe(
				blocker as never,
			);
	});

	test("needs the origin's boot to be this device's, on the same slot since", () => {
		const boots = (
			...entries: [string | null, string | null][]
		): readonly OsRecordedBoot[] =>
			entries.map(([bootId, bootname]) => ({ bootId, bootname }));
		// The boot running now is the origin's, however its ID is spelled.
		const now = {
			...ORIGIN,
			bootId: BOOT_ID.replaceAll("-", "").toUpperCase(),
		};
		expect(
			osStageUnsafeRecordBlocker(
				settled(PROVABLE, { origin: now, recordedBoots: [] }),
				RECORD,
				CANDIDATE,
			),
		).toBeNull();
		const cases: [readonly OsRecordedBoot[], string | null][] = [
			// A boot this device never recorded proves nothing.
			[boots(), "origin-unknown"],
			[boots([BOOT_ID, "A"]), "origin-unknown"],
			// A boot from B in between: A only looks untouched.
			[
				boots([ORIGIN.bootId, "A"], ["in-between", "B"], [BOOT_ID, "A"]),
				"booted-slot-changed",
			],
			// Boots before the origin's say nothing, readable or not.
			[
				boots(
					["older", "B"],
					[null, null],
					["no-slot", null],
					[ORIGIN.bootId.toUpperCase(), "A"],
					[BOOT_ID, "A"],
				),
				null,
			],
			// The origin's and this boot's slots are known without the entry.
			[boots([ORIGIN.bootId, null], [BOOT_ID, null]), null],
			// A boot since with no slot, or an entry that could not be read,
			// may have run from B.
			[
				boots([ORIGIN.bootId, "A"], ["no-slot", null], [BOOT_ID, "A"]),
				"origin-unknown",
			],
			[
				boots([ORIGIN.bootId, "A"], [null, null], [BOOT_ID, "A"]),
				"origin-unknown",
			],
			[boots([ORIGIN.bootId, "A"], [null, null]), "origin-unknown"],
		];
		for (const [recordedBoots, blocker] of cases)
			expect(
				osStageUnsafeRecordBlocker(
					settled(PROVABLE, { recordedBoots }),
					RECORD,
					CANDIDATE,
				),
			).toBe(blocker as never);
	});

	test("a good other slot needs the candidate's own version", () => {
		for (const candidate of ["", "fixture", "2026.10"])
			expect(osStageUnsafeRecordBlocker(settled(), RECORD, candidate)).toBe(
				"candidate-unknown",
			);
		// A bad other slot cannot boot whatever the candidate was.
		expect(
			osStageUnsafeRecordBlocker(settled(WRITTEN_BAD), RECORD, ""),
		).toBeNull();
	});

	test("an empty candidate version never matches an empty slot version", () => {
		expect(
			osStageUnsafeRecordBlocker(settled(slots({ version: "" })), RECORD, ""),
		).toBe("slots-unexpected");
	});
});

describe("osUnsafeEvidenceConsistent", () => {
	const snapshotOf = (rootSlots: readonly RootSlotStatus[], extra = {}) =>
		settled(rootSlots, {}, extra).snapshot;

	test("accepts a slot document that matches RAUC's snapshot", () => {
		expect(osUnsafeEvidenceConsistent(snapshotOf(PROVABLE), PROVABLE)).toBe(
			true,
		);
		expect(
			osUnsafeEvidenceConsistent(snapshotOf(OTHER_NEXT_BOOT), OTHER_NEXT_BOOT),
		).toBe(true);
	});

	test("rejects a slot document that disagrees with the snapshot", () => {
		// RAUC says the other slot is primary; the slot read says the booted one.
		expect(
			osUnsafeEvidenceConsistent(
				snapshotOf(PROVABLE, { bootPrimary: "rootfs.1" }),
				PROVABLE,
			),
		).toBe(false);
		// The slot read could not tell which slot is primary.
		expect(
			osUnsafeEvidenceConsistent(
				snapshotOf(PROVABLE),
				slots({ primary: null }, { primary: null }),
			),
		).toBe(false);
		// The booted slot changed between the two reads.
		expect(
			osUnsafeEvidenceConsistent(snapshotOf(PROVABLE), BOOTED_FROM_TARGET),
		).toBe(false);
		expect(osUnsafeEvidenceConsistent(snapshotOf(PROVABLE), [])).toBe(false);
		expect(
			osUnsafeEvidenceConsistent(snapshotOf(PROVABLE), [
				...PROVABLE,
				{ ...(PROVABLE[1] as RootSlotStatus), name: "rootfs.2" },
			]),
		).toBe(false);
	});
});

let configDir = "";
const env = { ...process.env };
const password = getConfig().ssh_pass;

beforeEach(() => {
	configDir = mkdtempSync(join(tmpdir(), "unsafe-reproof-"));
	setConfigFilePath(join(configDir, "config.json"));
	process.env.CERALIVE_STREAMING_MARKER = join(configDir, "streaming");
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	getConfig().ssh_pass = "fixture";
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
});

afterEach(() => {
	resetSshServiceRunner();
	setSshStatusDepsForTest({});
	resetPowerCommandRunner();
	resetOrchestratorRuntimeForTest();
	setOrchestratorStateFilePathForTest(null);
	updateStatus(false);
	updateStreamLifecycleState("idle");
	getConfig().ssh_pass = password;
	setConfigFilePath("config.json");
	notificationRemove("disruptive_action_refused");
	for (const notice of getPersistentNotifications(true).show)
		if (notice.name.startsWith("update:")) notificationRemove(notice.name);
	for (const key of [
		"NODE_ENV",
		"MOCK_MODE",
		"CERALIVE_STREAMING_MARKER",
		"CERALIVE_EVENTS_DIR",
	]) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	rmSync(configDir, { recursive: true, force: true });
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

/** SSH start through the real procedure; returns the result and the units run. */
async function sshStart() {
	const effects: string[] = [];
	setSshServiceRunner(async (action) => {
		effects.push(action);
	});
	setSshStatusDepsForTest({
		systemctlIsActive: async () => ({ stdout: "active\n", stderr: "" }),
		systemctlIsEnabled: async () => ({ stdout: "disabled\n", stderr: "" }),
		readShadow: () => "ceralive:$6$fixture:1:0:99999:7:::\n",
		broadcast: () => undefined,
	});
	const result = await call(sshStartProcedure, undefined, {
		context: buildControlContext(),
	});
	return { result, effects };
}

/**
 * Reboot or power off through the real procedure (which reads fresh power
 * evidence first); returns the result and the commands the runner received.
 */
async function power(action: "reboot" | "poweroff") {
	const commands: string[] = [];
	setPowerCommandRunner((command) => {
		commands.push(command);
		return undefined;
	});
	const result = await call(
		action === "reboot" ? rebootProcedure : poweroffProcedure,
		undefined,
		{ context: buildControlContext() },
	);
	// An admitted power action keeps its reservation until the device goes.
	resetDisruptiveActionReservationForTest();
	return { result, commands };
}

const refusedPower = {
	result: { success: false, error: "update_in_progress" },
	commands: [],
};
const admittedPower = (command: string) => ({
	result: { success: true },
	commands: [command],
});

function unsafeNow(
	evidence: Evidence,
	options: {
		readonly checks?: { count: number };
		readonly state?: OrchestratorState;
		readonly overrides?: Partial<OrchestratorRuntimeDeps>;
	} = {},
): void {
	setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
	setOrchestratorRuntimeDepsForTest(
		deps(
			evidence,
			{ stages: 0 },
			{
				readRecordedBoots,
				...osManifestCounter(options.checks ?? { count: 0 }),
				...options.overrides,
			},
		),
	);
	setOrchestratorStateForTest(options.state ?? UNSAFE);
	saveOrchestratorState(getOrchestratorState());
}

function osManifestCounter(counter: { count: number }) {
	return {
		checkOsManifest: async () => {
			counter.count++;
			return {
				available: true,
				rateLimited: false,
				failed: false,
				reason: "",
				manifest,
			};
		},
	};
}

describe("a dropped streaming download (RAUC stuck, then gone)", () => {
	test("refuses power only without fresh evidence, and never SSH start", async () => {
		// Given the record the backend writes when the download drops, while
		// `rauc status` hangs behind the install thread in D state.
		const evidence: Evidence = {
			operation: "unreadable",
			quiescent: false,
			slots: OTHER_NEXT_BOOT,
			receipt: false,
			armed: false,
			origin: ORIGIN,
		};
		unsafeNow(evidence);
		await runOrchestratorTick();
		expect(await power("reboot")).toEqual(refusedPower);
		expect(await power("poweroff")).toEqual(refusedPower);
		// SSH start cannot make the device boot anything: never refused for it.
		const live = await sshStart();
		expect(live.result).toEqual({ success: true });
		expect(live.effects).toEqual(["start"]);
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "busy",
		});

		// RAUC still answers "running" a little later: still live.
		evidence.operation = "running";
		await runOrchestratorTick();
		expect(await power("reboot")).toEqual(refusedPower);

		// When the NBD timeout ends the install thread: RAUC idle, no writer.
		evidence.operation = "idle";
		evidence.quiescent = true;
		await runOrchestratorTick();

		// Then the record stays (the other slot is next boot) and power stays
		// refused: a restart now could boot the half-written slot.
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			osStageRecovery: { mode: "unsafe" },
		});
		expect(await power("reboot")).toEqual(refusedPower);
		expect(await power("poweroff")).toEqual(refusedPower);
		const allowed = await sshStart();
		expect(allowed.effects).toEqual(["start"]);
		expect(allowed.result).toEqual({ success: true });
		// And the check press says what keeps it, not "busy".
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
	});

	test("clears the record on the tick once RAUC is gone and the slots prove it", async () => {
		const checks = { count: 0 };
		const evidence: Evidence = {
			operation: "unreadable",
			quiescent: false,
			slots: WRITTEN_BAD,
			receipt: false,
			armed: false,
			origin: ORIGIN,
		};
		unsafeNow(evidence, { checks });
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		evidence.operation = "idle";
		evidence.quiescent = true;
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery).toMatchObject({
			mode: "operator",
		});
		expect(getOrchestratorState().failureReason).toBeNull();
		// The due package check runs on the first tick, the image check next.
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(checks.count).toBe(1);
		expect(getOrchestratorState().phase).toBe("os-available");
		expect(await power("reboot")).toEqual(admittedPower("reboot"));
	});

	test("re-reads a blocked record at most every ten minutes once RAUC was idle", async () => {
		let now = NOW;
		let slotReads = 0;
		const evidence = quiet(OTHER_NEXT_BOOT);
		unsafeNow(evidence, {
			overrides: {
				now: () => now,
				readRootSlots: async () => {
					slotReads++;
					return evidence.slots;
				},
			},
		});
		await runOrchestratorTick();
		const first = slotReads;
		expect(first).toBeGreaterThan(0);
		now += 60_000;
		await runOrchestratorTick();
		expect(slotReads).toBe(first);
		// When the layout changes (slot sync made the booted slot primary
		// again) and the interval has passed, the next tick proves it.
		evidence.slots = PROVABLE;
		now = NOW + 10 * 60_000;
		await runOrchestratorTick();
		expect(slotReads).toBeGreaterThan(first);
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("operator");
	});

	test("keeps the record while the slot read disagrees with RAUC's snapshot", async () => {
		// RAUC's own status says the other slot is primary; a slot document that
		// claims the booted one is primary proves nothing.
		unsafeNow(quiet(PROVABLE, { bootPrimary: "rootfs.1" }));
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await power("reboot")).toEqual(refusedPower);
	});

	test("keeps the record when RAUC would prove it but the slot read says the other slot boots next", async () => {
		// RAUC's snapshot alone would prove the record. The slot document read
		// after it names the other slot as primary, so the two reads describe
		// different layouts and the proof learns nothing. Power still follows
		// RAUC's own answer for the next boot.
		unsafeNow(quiet(PROVABLE), {
			overrides: { readRootSlots: async () => OTHER_NEXT_BOOT },
		});
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(getOrchestratorState().failureReason).toBe("rauc_recovery_unproven");
	});
});

describe("power evidence for an unsafe record", () => {
	test("admits power while the record stays, when the booted slot boots next", async () => {
		// A record from before the origin was recorded can never be proven
		// again, but nothing keeps the device from restarting into this slot.
		unsafeNow(quiet(PROVABLE, { origin: null }), { state: LEGACY_UNSAFE });
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
		expect(await power("reboot")).toEqual(admittedPower("reboot"));
		expect(await power("poweroff")).toEqual(admittedPower("poweroff"));
	});

	test("never admits power on the gate alone, without a fresh read", async () => {
		unsafeNow(quiet(PROVABLE, { origin: null }), { state: LEGACY_UNSAFE });
		await runOrchestratorTick();
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: false,
			reason: "update_in_progress",
		});
		expect(
			getDisruptiveActionDecision({ powerAction: "factory-reset" }),
		).toEqual({ allowed: false, reason: "update_in_progress" });
		// Boot-neutral work is not held by the record.
		expect(getDisruptiveActionDecision()).toEqual({ allowed: true });
	});

	test("refuses power when an activation is armed", async () => {
		unsafeNow(quiet(PROVABLE, { origin: null, armed: true }), {
			state: LEGACY_UNSAFE,
		});
		expect(await power("reboot")).toEqual(refusedPower);
	});

	test("an unreadable read yields no evidence", async () => {
		const evidence = quiet(PROVABLE, { origin: null });
		unsafeNow(evidence, { state: LEGACY_UNSAFE });
		const fresh = await readUnsafeRecordPowerEvidence();
		expect(
			getDisruptiveActionDecision({
				powerAction: "reboot",
				powerEvidence: fresh,
			}),
		).toEqual({ allowed: true });
		evidence.operation = "unreadable";
		expect(await readUnsafeRecordPowerEvidence()).toBeNull();
	});

	test("evidence expires after five seconds", async () => {
		let now = NOW;
		unsafeNow(quiet(PROVABLE, { origin: null }), {
			state: LEGACY_UNSAFE,
			overrides: { now: () => now },
		});
		const powerEvidence = await readUnsafeRecordPowerEvidence();
		now += 5_000;
		expect(
			getDisruptiveActionDecision({ powerAction: "reboot", powerEvidence }),
		).toEqual({ allowed: true });
		now += 1;
		expect(
			getDisruptiveActionDecision({ powerAction: "reboot", powerEvidence }),
		).toEqual({ allowed: false, reason: "update_in_progress" });
	});

	test("the five seconds count from the start of the read", async () => {
		let now = NOW;
		unsafeNow(quiet(PROVABLE, { origin: null }), {
			state: LEGACY_UNSAFE,
			overrides: {
				now: () => now,
				// The last check of the read answers four seconds late.
				readActivationArmed: async () => {
					now += 4_000;
					return false;
				},
			},
		});
		const powerEvidence = await readUnsafeRecordPowerEvidence();
		now += 1_000;
		expect(
			getDisruptiveActionDecision({ powerAction: "reboot", powerEvidence }),
		).toEqual({ allowed: true });
		now += 1;
		expect(
			getDisruptiveActionDecision({ powerAction: "reboot", powerEvidence }),
		).toEqual({ allowed: false, reason: "update_in_progress" });
	});

	test("a read that took longer than five seconds admits nothing", async () => {
		let now = NOW;
		unsafeNow(quiet(PROVABLE, { origin: null }), {
			state: LEGACY_UNSAFE,
			overrides: {
				now: () => now,
				readActivationArmed: async () => {
					now += 6_000;
					return false;
				},
			},
		});
		expect(await power("reboot")).toEqual(refusedPower);
	});

	test("a read admits only the request that made it", async () => {
		unsafeNow(quiet(PROVABLE, { origin: null }), { state: LEGACY_UNSAFE });
		const powerEvidence = await readUnsafeRecordPowerEvidence();
		expect(powerEvidence).not.toBeNull();
		// Another press in the same moment did not read and is not admitted.
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: false,
			reason: "update_in_progress",
		});
		expect(
			getDisruptiveActionDecision({ powerAction: "reboot", powerEvidence }),
		).toEqual({ allowed: true });
	});

	test("refuses power when the booted slot is not the device mounted as root", async () => {
		unsafeNow(quiet(PROVABLE, { origin: null, bootedHealthy: false }), {
			state: LEGACY_UNSAFE,
		});
		expect(await readUnsafeRecordPowerEvidence()).toBeNull();
		expect(await power("reboot")).toEqual(refusedPower);
	});

	test("a read cannot admit power for an attempt persisted while it ran", async () => {
		const read = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		unsafeNow(quiet(PROVABLE, { origin: null }), {
			state: LEGACY_UNSAFE,
			overrides: {
				observeOsWriter: async () => {
					read.resolve();
					await answer.promise;
					return writerObservation(quiet(PROVABLE, { origin: null }));
				},
			},
		});
		const press = power("reboot");
		await read.promise;
		// Another process starts an attempt and persists it during the read.
		const attempt = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
		saveOrchestratorState({
			...LEGACY_UNSAFE,
			phase: "os-staging",
			failureReason: null,
			osStageRecovery: {
				...unsafeRecord(),
				attemptId: attempt,
				activeAttemptId: attempt,
				mode: "automatic",
				reason: null,
			},
		});
		answer.resolve();
		expect(await press).toEqual(refusedPower);
	});

	test("evidence stops admitting once the persisted record changes", async () => {
		unsafeNow(quiet(PROVABLE, { origin: null }), { state: LEGACY_UNSAFE });
		const powerEvidence = await readUnsafeRecordPowerEvidence();
		saveOrchestratorState(unsafeState("dddddddd-dddd-4ddd-8ddd-dddddddddddd"));
		expect(
			getDisruptiveActionDecision({ powerAction: "reboot", powerEvidence }),
		).toEqual({ allowed: false, reason: "update_in_progress" });
	});

	test("evidence read for one record does not carry to the next", async () => {
		unsafeNow(quiet(PROVABLE, { origin: null }), { state: LEGACY_UNSAFE });
		const powerEvidence = await readUnsafeRecordPowerEvidence();
		setOrchestratorStateForTest(
			unsafeState("dddddddd-dddd-4ddd-8ddd-dddddddddddd"),
		);
		expect(
			getDisruptiveActionDecision({ powerAction: "reboot", powerEvidence }),
		).toEqual({ allowed: false, reason: "update_in_progress" });
	});

	test("a deferred completion reboot reads fresh evidence on each retry", async () => {
		const wakeups: Array<() => Promise<void>> = [];
		setDisruptiveRetryClockForTest({
			schedule: (run) => {
				wakeups.push(run);
				return () => undefined;
			},
		});
		const calls: string[] = [];
		try {
			const evidence = quiet(OTHER_NEXT_BOOT, { origin: null });
			unsafeNow(evidence, { state: LEGACY_UNSAFE });
			requestCompletionReboot(() => {
				calls.push("reboot");
			});
			expect(calls).toEqual([]);
			// The other slot boots next: a retry reads again and still refuses.
			await wakeups.shift()?.();
			expect(calls).toEqual([]);
			evidence.slots = PROVABLE;
			await wakeups.shift()?.();
			expect(calls).toEqual(["reboot"]);
			expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		} finally {
			resetCompletionRebootForTest();
			setDisruptiveRetryClockForTest(null);
			resetDisruptiveActionReservationForTest();
		}
	});

	test("a remote reboot reads its own evidence before it is confirmed", async () => {
		let presses = 0;
		const remoteReboot = async () => {
			const submitted: unknown[] = [];
			const safe = Bun.spawnSync(["true"]);
			const spawn = spyOn(Bun, "spawnSync").mockImplementation((argv) => {
				submitted.push(argv);
				return safe;
			});
			const frame: Command = {
				v: 1,
				kind: "command",
				type: "system.reboot",
				cid: `reproof-reboot-${++presses}`,
				role: "owner",
			};
			const routeDeps = {
				context: buildControlContext(),
				seenCids: createSeenCidStore(),
				sendResult: (_: Result) => true,
				sendDeliveryAck: () => true,
			};
			try {
				await routeCommand(frame, routeDeps);
				await routeCommand(
					{ ...frame, type: "self_fencing.confirm" },
					routeDeps,
				);
				return submitted;
			} finally {
				spawn.mockRestore();
				resetSelfFencingState();
				resetDisruptiveActionReservationForTest();
			}
		};
		const evidence = quiet(OTHER_NEXT_BOOT, { origin: null });
		unsafeNow(evidence, { state: LEGACY_UNSAFE });
		expect(await remoteReboot()).toEqual([]);
		evidence.slots = PROVABLE;
		expect(await remoteReboot()).toEqual([["systemctl", "reboot"]]);
	});
});

test("a check press while another settlement holds CONTROL answers busy", async () => {
	unsafeNow(quiet(OTHER_NEXT_BOOT), {
		overrides: {
			acquireOsStageControl: async () => {
				throw new OsStageError("os_update_lock_held");
			},
		},
	});
	expect(await checkUpdatesNow()).toEqual({ started: false, reason: "busy" });
	expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
});

test("a tick while another settlement holds CONTROL keeps the record and goes on", async () => {
	const warn = spyOn(logger, "warn");
	try {
		unsafeNow(quiet(PROVABLE), {
			overrides: {
				// Only the re-proof's own CONTROL request meets a held lock; the
				// tick's earlier settlements take it as usual.
				acquireOsStageControl: (...args) => {
					if (new Error().stack?.includes("maybeConfirmOsStageRecovery"))
						return Promise.reject(new OsStageError("os_update_lock_held"));
					return acquireTestOsStageControl(...args);
				},
			},
		});
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		// A held lock is a busy moment, not a failed tick.
		expect(
			warn.mock.calls.some(([message]) =>
				String(message).includes("tick failed"),
			),
		).toBe(false);
	} finally {
		warn.mockRestore();
	}
});

test("logs name the notice and version, never the bundle URL", async () => {
	const warn = spyOn(logger, "warn");
	const info = spyOn(logger, "info");
	try {
		const evidence = quiet(OTHER_NEXT_BOOT);
		unsafeNow(evidence);
		await runOrchestratorTick();
		evidence.slots = PROVABLE;
		await checkUpdatesNow();
		const event = (name: string) =>
			[...warn.mock.calls, ...info.mock.calls].find(
				([, fields]) =>
					(fields as { event?: string } | undefined)?.event === name,
			)?.[1] as Record<string, unknown> | undefined;
		const blocked = event("os-unsafe-record-blocked");
		const confirmed = event("os-unsafe-record-confirmed");
		expect(blocked).toMatchObject({
			version: CANDIDATE,
			blocker: "other-slot-next-boot",
		});
		expect(typeof blocked?.noticeId).toBe("string");
		expect(confirmed).toMatchObject({ version: CANDIDATE });
		expect(JSON.stringify([blocked, confirmed])).not.toContain("https://");
		expect(JSON.stringify([blocked, confirmed])).not.toContain("candidateKey");
	} finally {
		warn.mockRestore();
		info.mockRestore();
	}
});

describe("after a restart", () => {
	async function boot(
		evidence: Evidence,
		checks = { count: 0 },
		persisted: OrchestratorState = UNSAFE,
	) {
		setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
		saveOrchestratorState(persisted);
		await startUpdateOrchestrator(
			deps(
				evidence,
				{ stages: 0 },
				{ readRecordedBoots, ...osManifestCounter(checks) },
			),
		);
	}

	test("proves the record again with no install live and the slots as before, then checks", async () => {
		const checks = { count: 0 };
		await boot(quiet(WRITTEN_BAD), checks);
		expect(getOrchestratorState().osStageRecovery).toMatchObject({
			mode: "operator",
		});
		expect(getOrchestratorState().failureReason).toBeNull();
		// The due package check runs on the first tick, the image check next.
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(checks.count).toBe(1);
		expect(getOrchestratorState().phase).toBe("os-available");
	});

	test("keeps it unsafe and refuses power when the other slot is next boot", async () => {
		const checks = { count: 0 };
		await boot(quiet(OTHER_NEXT_BOOT), checks);
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: "rauc_recovery_unproven",
			osStageRecovery: { mode: "unsafe" },
		});
		expect(checks.count).toBe(0);
		expect(
			getPersistentNotifications(true).show.some((notice) =>
				notice.name.startsWith("update:"),
			),
		).toBe(true);
		expect(await power("reboot")).toEqual(refusedPower);
		expect((await sshStart()).result).toEqual({ success: true });
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
	});

	test("keeps it unsafe after booting the slot the attempt wrote", async () => {
		// A booted, B written, then a restart into B: B now looks like the
		// booted, primary slot and A like a good other slot.
		await boot(quiet(BOOTED_FROM_TARGET));
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
	});

	test("keeps a record with no recorded origin unsafe", async () => {
		await boot(quiet(PROVABLE, { origin: null }), { count: 0 }, LEGACY_UNSAFE);
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
	});

	test("keeps it unsafe while RAUC does not answer, and refuses a restart then", async () => {
		await boot({
			operation: "unreadable",
			quiescent: false,
			slots: PROVABLE,
			receipt: false,
			armed: false,
			origin: ORIGIN,
		});
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await power("reboot")).toEqual(refusedPower);
	});
});

describe("records that must stay unsafe", () => {
	test("an attempt intent that cannot be read keeps the record", async () => {
		// The intent's own recovery runs first and retires an intent it can
		// match; one it cannot read may name the other slot, so nothing clears.
		const store = {
			read: () => {
				throw new OsStageError("rauc_recovery_unproven");
			},
		} as unknown as OsAttemptIntentStore;
		unsafeNow(quiet(PROVABLE), { overrides: { osAttemptIntentStore: store } });
		await runOrchestratorTick().catch(() => undefined);
		await checkUpdatesNow().catch(() => undefined);
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: "rauc_recovery_unproven",
			osStageRecovery: { mode: "unsafe" },
		});
	});

	test("an origin taken on a boot this device never recorded keeps the record", async () => {
		unsafeNow(quiet(PROVABLE), {
			overrides: {
				readRecordedBoots: () => [{ bootId: BOOT_ID, bootname: "A" }],
			},
		});
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
	});

	test("a boot from the other slot since the origin keeps the record", async () => {
		unsafeNow(quiet(PROVABLE), {
			overrides: {
				readRecordedBoots: () => [
					{ bootId: ORIGIN.bootId, bootname: "A" },
					{ bootId: "in-between", bootname: "B" },
					{ bootId: BOOT_ID, bootname: "A" },
				],
			},
		});
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
	});

	test("a boot since the origin with no slot or an unreadable entry keeps the record", async () => {
		// The boot store holds journal-style IDs: 32 hex digits.
		const origin = { ...ORIGIN, bootId: "1".repeat(32) };
		const versions = {
			bootId: origin.bootId,
			slot: "A",
			osImage: null,
			board: null,
			boardModel: null,
			ceraui: "fixture",
			engine: null,
			senderVersion: null,
			kernel: null,
			bun: null,
		};
		const record = (bootId: string, slot: string | null, startedAt: number) =>
			appendBoot({
				bootId,
				startedAt,
				versions: { ...versions, bootId, slot },
			});
		const between = [
			() => undefined,
			() => record("2".repeat(32), null, 2),
			(dir: string) => appendFileSync(join(dir, "boots.jsonl"), "{\n"),
		];
		const modes: string[] = [];
		for (const write of between) {
			const dir = tempDir();
			process.env.CERALIVE_EVENTS_DIR = dir;
			record(origin.bootId, "A", 1);
			write(dir);
			record(BOOT_ID.replaceAll("-", ""), "A", 3);
			// The runtime reads the device's own boot store.
			unsafeNow(quiet(PROVABLE, { origin }), {
				overrides: { readRecordedBoots: undefined },
			});
			await runOrchestratorTick();
			modes.push(getOrchestratorState().osStageRecovery?.mode ?? "none");
			resetOrchestratorRuntimeForTest();
		}
		expect(modes).toEqual(["operator", "unsafe", "unsafe"]);
	});

	test("a candidate key without a version keeps a good other slot's record", async () => {
		const record = { ...UNSAFE.osStageRecovery, candidateKey: "|fixture" };
		unsafeNow(quiet(PROVABLE), {
			state: { ...UNSAFE, osStageRecovery: record },
		});
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
	});

	test("an other slot holding the candidate version keeps the record", async () => {
		unsafeNow(quiet(slots({ version: CANDIDATE })));
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
	});
});

test("Start Stream is admitted while the record stays unsafe", async () => {
	unsafeNow(quiet(OTHER_NEXT_BOOT));
	await runOrchestratorTick();
	expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
	await using stream = await streamRpcFixture();
	const reply = await stream.request();
	expect(reply.error).toBeUndefined();
	expect(stream.launches()).toBe(1);
});

test("Start Stream is admitted while RAUC still does not answer", async () => {
	unsafeNow({
		operation: "unreadable",
		quiescent: false,
		slots: PROVABLE,
		receipt: false,
		armed: false,
		origin: ORIGIN,
	});
	await using stream = await streamRpcFixture();
	const reply = await stream.request();
	expect(reply.error).toBeUndefined();
	expect(stream.launches()).toBe(1);
});

describe("through the production RAUC observer", () => {
	// The ROCK capture: rootfs.1 (B) booted and good, rootfs.0 (A) marked bad
	// by the attempt, RAUC's main process alone in its cgroup.
	const saved = { ...defaultRaucObservationDeps };
	afterEach(() => Object.assign(defaultRaucObservationDeps, saved));

	async function realRauc(options: {
		readonly operation: "idle" | "installing";
		readonly bootPrimary: "rootfs.1" | "rootfs.0";
		readonly state?: OrchestratorState;
		/** The device mounted as root; the booted slot's by default. */
		readonly rootDevice?: string;
		/** RAUC's operation per D-Bus read; `operation` by default. */
		readonly busctl?: () => Promise<string>;
	}) {
		const fixture = rockHelperFixture([]).deps;
		Object.assign(defaultRaucObservationDeps, fixture, {
			...(options.rootDevice
				? { rootDevice: async () => options.rootDevice }
				: {}),
			run: async (...args: Parameters<typeof fixture.run>) => {
				const [argv] = args;
				if (argv[0] === "busctl")
					return {
						exitCode: 0,
						stderr: "",
						stdout: `s "${options.busctl ? await options.busctl() : options.operation}"\n`,
					};
				const reply = await fixture.run(...args);
				if (argv[0] === "systemctl") return reply;
				return {
					...reply,
					stdout: JSON.stringify({
						...JSON.parse(reply.stdout),
						boot_primary: options.bootPrimary,
					}),
				};
			},
		});
		await reconcileOsStageStartup({
			acquireControl: acquireTestOsStageControl,
			readJob: async () => null,
			run: async () => ({
				exitCode: 0,
				stdout: "LoadState=not-found\n",
				stderr: "",
			}),
			sweep: async () => {},
		});
		const rootSlots: readonly RootSlotStatus[] = [
			{
				name: "rootfs.1",
				bootname: "B",
				state: "booted",
				bootStatus: "good",
				version: "2026.9.0",
				lastSyncedAt: null,
				primary: options.bootPrimary === "rootfs.1",
			},
			{
				name: "rootfs.0",
				bootname: "A",
				state: "inactive",
				bootStatus: "bad",
				version: null,
				lastSyncedAt: null,
				primary: options.bootPrimary === "rootfs.0",
			},
		];
		unsafeNow(quiet(rootSlots), {
			state: options.state,
			overrides: {
				// Leave the runtime on its own observer, not the harness stub.
				observeOsWriter: undefined,
				readRootSlots: async () => rootSlots,
				readOsAttemptOrigin: () => ({
					...ORIGIN,
					bootedSlot: "rootfs.1",
					targetSlot: "rootfs.0",
				}),
				readRecordedBoots: () => [{ bootId: ORIGIN.bootId, bootname: "B" }],
				readBootId: async () => "boot-B",
				readHealthyState: async () => ({
					boot_id: "boot-B",
					slot: "B",
					build_id: "build",
					dpkg_status_sha256: "a".repeat(64),
					recorded_at: "now",
				}),
			},
		});
	}

	test("keeps the record and refuses power while RAUC reports an install", async () => {
		await realRauc({ operation: "installing", bootPrimary: "rootfs.1" });
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await power("reboot")).toEqual(refusedPower);
		expect((await sshStart()).result).toEqual({ success: true });
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "busy",
		});
	});

	test("proves the record once RAUC is idle and the booted slot boots next", async () => {
		await realRauc({ operation: "idle", bootPrimary: "rootfs.1" });
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery).toMatchObject({
			mode: "operator",
		});
		expect(getOrchestratorState().failureReason).toBeNull();
	});

	test("admits power for a record it cannot prove, on a fresh idle read", async () => {
		await realRauc({
			operation: "idle",
			bootPrimary: "rootfs.1",
			state: LEGACY_UNSAFE,
		});
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await power("reboot")).toEqual(admittedPower("reboot"));
	});

	test("refuses power when RAUC's booted slot is not the device mounted as root", async () => {
		await realRauc({
			operation: "idle",
			bootPrimary: "rootfs.1",
			state: LEGACY_UNSAFE,
			rootDevice: "179:4",
		});
		expect(await power("reboot")).toEqual(refusedPower);
	});

	test("refuses power when RAUC starts installing during the read", async () => {
		let reads = 0;
		let pressed = false;
		await realRauc({
			operation: "idle",
			bootPrimary: "rootfs.1",
			state: LEGACY_UNSAFE,
			// The press's first Operation read is idle, every later one not.
			busctl: async () => (pressed && ++reads > 1 ? "installing" : "idle"),
		});
		pressed = true;
		expect(await power("reboot")).toEqual(refusedPower);
	});

	test("overlapping presses each need their own idle read", async () => {
		const firstRead = Promise.withResolvers<void>();
		const secondRead = Promise.withResolvers<void>();
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();
		let reads = 0;
		await realRauc({
			operation: "idle",
			bootPrimary: "rootfs.1",
			state: LEGACY_UNSAFE,
			busctl: () => {
				reads++;
				if (reads === 1) {
					firstRead.resolve();
					return first.promise;
				}
				if (reads === 2) {
					secondRead.resolve();
					return second.promise;
				}
				return Promise.resolve("idle");
			},
		});
		const commands: string[] = [];
		let submissions = 0;
		setPowerCommandRunner((command) => {
			// The first press's command never reaches the system.
			if (++submissions === 1)
				throw Object.assign(new Error("fixture could not submit"), {
					code: "ENOENT",
				});
			commands.push(command);
			return undefined;
		});
		const context = { context: buildControlContext() };
		const firstPress = call(rebootProcedure, undefined, context);
		await firstRead.promise;
		const secondPress = call(rebootProcedure, undefined, context);
		await secondRead.promise;
		first.resolve("idle");
		await firstPress;
		// RAUC began installing before the second press's own read answered.
		second.resolve("installing");
		expect(await secondPress).toEqual(refusedPower.result);
		expect(commands).toEqual([]);
		resetDisruptiveActionReservationForTest();
	});

	test("keeps the record and refuses power when RAUC would boot the other slot", async () => {
		await realRauc({ operation: "idle", bootPrimary: "rootfs.0" });
		await runOrchestratorTick();
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(await power("reboot")).toEqual(refusedPower);
		expect(await power("poweroff")).toEqual(refusedPower);
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
	});
});
