/**
 * A settled `unsafe` OS record (a dropped streaming download the device could
 * not prove harmless when it ended) is re-proven without a person, and while
 * it waits it never blocks a restart, power off or SSH start once RAUC is
 * seen idle. Records whose other slot might boot something half-written stay
 * `unsafe`, and the check press says so instead of a bare "busy".
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { getConfig, setConfigFilePath } from "../modules/config.ts";
import { buildControlContext } from "../modules/remote-control/control-context.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { getDisruptiveActionDecision } from "../modules/system/disruptive-action-runtime.ts";
import {
	resetSshServiceRunner,
	setSshServiceRunner,
	setSshStatusDepsForTest,
} from "../modules/system/ssh.ts";
import type { OsAttemptIntentStore } from "../modules/system/update-orchestrator/os-attempt-intent-store.ts";
import { OsStageError } from "../modules/system/update-orchestrator/os-stage-error.ts";
import {
	type OsStageSettlementEvidence,
	osStageUnsafeRecordBlocker,
} from "../modules/system/update-orchestrator/os-stage-retry.ts";
import {
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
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
import { sshStartProcedure } from "../rpc/procedures/system.procedure.ts";
import { streamRpcFixture } from "./helpers/os-attempt-intent-stream-rpc.ts";
import { deps, dirs, tempDir } from "./helpers/os-recovery-resume-harness.ts";
import {
	BOOT_ID,
	type Evidence,
	manifest,
	NOW,
	unsafeRecord,
} from "./helpers/os-recovery-resume-inputs.ts";

const CANDIDATE = manifest.version;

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
/** The other slot is RAUC's boot primary: the next boot would take it. */
const OTHER_NEXT_BOOT = slots({ primary: true }, { primary: false });

const UNSAFE: OrchestratorState = {
	...initialOrchestratorState(0),
	phase: "failed",
	failureReason: "rauc_recovery_unproven",
	osStageRecovery: unsafeRecord(),
};

const settled = (
	overrides: Partial<OsStageSettlementEvidence> = {},
): OsStageSettlementEvidence => ({
	raucOperation: "idle",
	writerQuiescent: true,
	rootSlots: PROVABLE,
	healthyBootId: BOOT_ID,
	bootId: BOOT_ID,
	stagedReceiptPresent: false,
	activationArmed: false,
	...overrides,
});

describe("osStageUnsafeRecordBlocker", () => {
	test("proves a good, non-primary other slot on another version", () => {
		expect(osStageUnsafeRecordBlocker(settled(), CANDIDATE, false)).toBeNull();
		expect(
			osStageUnsafeRecordBlocker(
				settled({ rootSlots: slots({ version: null }) }),
				CANDIDATE,
				false,
			),
		).toBeNull();
	});

	test("proves the layout an ordinary failed stage leaves (other slot bad)", () => {
		expect(
			osStageUnsafeRecordBlocker(
				settled({ rootSlots: slots({ bootStatus: "bad", primary: null }) }),
				CANDIDATE,
				false,
			),
		).toBeNull();
	});

	test("names the first fact that keeps the record", () => {
		const cases: [Partial<OsStageSettlementEvidence>, boolean, string][] = [
			[{ raucOperation: "running" }, false, "install-live"],
			[{ writerQuiescent: false }, false, "install-live"],
			[{}, true, "attempt-intent"],
			[{ stagedReceiptPresent: true }, false, "staged-receipt"],
			[{ activationArmed: true }, false, "activation-armed"],
			[{ healthyBootId: null }, false, "boot-unproven"],
			[{ healthyBootId: "other-boot" }, false, "boot-unproven"],
			[{ rootSlots: PROVABLE.slice(0, 1) }, false, "slots-unexpected"],
			[
				{ rootSlots: slots({}, { bootStatus: "bad" }) },
				false,
				"slots-unexpected",
			],
			[
				{ rootSlots: slots({ bootStatus: "unknown" }) },
				false,
				"slots-unexpected",
			],
			[{ rootSlots: OTHER_NEXT_BOOT }, false, "other-slot-next-boot"],
			[
				{ rootSlots: slots({ primary: null }, { primary: null }) },
				false,
				"other-slot-next-boot",
			],
			[
				{ rootSlots: slots({ version: CANDIDATE }) },
				false,
				"other-slot-holds-candidate",
			],
		];
		for (const [evidence, intent, blocker] of cases)
			expect(
				osStageUnsafeRecordBlocker(settled(evidence), CANDIDATE, intent),
			).toBe(blocker as never);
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
	resetOrchestratorRuntimeForTest();
	setOrchestratorStateFilePathForTest(null);
	updateStatus(false);
	updateStreamLifecycleState("idle");
	getConfig().ssh_pass = password;
	setConfigFilePath("config.json");
	notificationRemove("disruptive_action_refused");
	for (const notice of getPersistentNotifications(true).show)
		if (notice.name.startsWith("update:")) notificationRemove(notice.name);
	for (const key of ["NODE_ENV", "MOCK_MODE", "CERALIVE_STREAMING_MARKER"]) {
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

function unsafeNow(evidence: Evidence, manifestChecks = { count: 0 }): void {
	setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
	setOrchestratorRuntimeDepsForTest(
		deps(evidence, { stages: 0 }, osManifestCounter(manifestChecks)),
	);
	setOrchestratorStateForTest(UNSAFE);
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
	test("refuses Reboot and SSH start only while the install may be live", async () => {
		// Given the record the backend writes when the download drops, while
		// `rauc status` hangs behind the install thread in D state.
		const evidence: Evidence = {
			operation: "unreadable",
			quiescent: false,
			slots: OTHER_NEXT_BOOT,
			receipt: false,
			armed: false,
		};
		unsafeNow(evidence);
		await runOrchestratorTick();
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: false,
			reason: "update_in_progress",
		});
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: false,
			reason: "update_in_progress",
		});
		const refused = await sshStart();
		expect(refused.result).toEqual({
			success: false,
			error: "update_in_progress",
		});
		expect(refused.effects).toEqual([]);
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "busy",
		});

		// RAUC still answers "running" a little later: still live.
		evidence.operation = "running";
		await runOrchestratorTick();
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: false,
			reason: "update_in_progress",
		});

		// When the NBD timeout ends the install thread: RAUC idle, no writer.
		evidence.operation = "idle";
		evidence.quiescent = true;
		await runOrchestratorTick();

		// Then the record stays (the other slot is next boot), but a restart,
		// power off and SSH are no longer refused for it.
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			osStageRecovery: { mode: "unsafe" },
		});
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: true,
		});
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: true,
		});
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
			slots: PROVABLE,
			receipt: false,
			armed: false,
		};
		unsafeNow(evidence, checks);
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
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: true,
		});
	});

	test("re-reads a blocked record at most every ten minutes once RAUC was idle", async () => {
		let now = NOW;
		let slotReads = 0;
		const evidence: Evidence = {
			operation: "idle",
			quiescent: true,
			slots: OTHER_NEXT_BOOT,
			receipt: false,
			armed: false,
		};
		setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
		setOrchestratorRuntimeDepsForTest(
			deps(
				evidence,
				{ stages: 0 },
				{
					now: () => now,
					readRootSlots: async () => {
						slotReads++;
						return evidence.slots;
					},
				},
			),
		);
		setOrchestratorStateForTest(UNSAFE);
		saveOrchestratorState(getOrchestratorState());
		await runOrchestratorTick();
		const first = slotReads;
		expect(first).toBeGreaterThan(0);
		now += 60_000;
		await runOrchestratorTick();
		expect(slotReads).toBe(first);
		// When the layout changes (the slot was marked good and not primary by
		// a later sync) and the interval has passed, the next tick proves it.
		evidence.slots = PROVABLE;
		now = NOW + 10 * 60_000;
		await runOrchestratorTick();
		expect(slotReads).toBeGreaterThan(first);
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("operator");
	});
});

describe("after a restart", () => {
	async function boot(evidence: Evidence, checks = { count: 0 }) {
		setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
		saveOrchestratorState(UNSAFE);
		await startUpdateOrchestrator(
			deps(evidence, { stages: 0 }, osManifestCounter(checks)),
		);
	}

	test("proves the record again with no install live and the slots as before, then checks", async () => {
		const checks = { count: 0 };
		await boot(
			{
				operation: "idle",
				quiescent: true,
				slots: PROVABLE,
				receipt: false,
				armed: false,
			},
			checks,
		);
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

	test("keeps it unsafe when the other slot is next boot, without blocking a restart", async () => {
		const checks = { count: 0 };
		await boot(
			{
				operation: "idle",
				quiescent: true,
				slots: OTHER_NEXT_BOOT,
				receipt: false,
				armed: false,
			},
			checks,
		);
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
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: true,
		});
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
		});
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: false,
			reason: "update_in_progress",
		});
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
		setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
		setOrchestratorRuntimeDepsForTest(
			deps(
				{
					operation: "idle",
					quiescent: true,
					slots: PROVABLE,
					receipt: false,
					armed: false,
				},
				{ stages: 0 },
				{ osAttemptIntentStore: store },
			),
		);
		setOrchestratorStateForTest(UNSAFE);
		saveOrchestratorState(getOrchestratorState());
		await runOrchestratorTick().catch(() => undefined);
		await checkUpdatesNow().catch(() => undefined);
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: "rauc_recovery_unproven",
			osStageRecovery: { mode: "unsafe" },
		});
	});

	test("an other slot holding the candidate version keeps the record", async () => {
		unsafeNow({
			operation: "idle",
			quiescent: true,
			slots: slots({ version: CANDIDATE }),
			receipt: false,
			armed: false,
		});
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
		expect(getOrchestratorState().osStageRecovery?.mode).toBe("unsafe");
	});
});

test("Start Stream is admitted while the record stays unsafe", async () => {
	unsafeNow({
		operation: "idle",
		quiescent: true,
		slots: OTHER_NEXT_BOOT,
		receipt: false,
		armed: false,
	});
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
	});
	await using stream = await streamRpcFixture();
	const reply = await stream.request();
	expect(reply.error).toBeUndefined();
	expect(stream.launches()).toBe(1);
});
