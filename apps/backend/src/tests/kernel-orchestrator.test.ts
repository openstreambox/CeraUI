import { afterEach, expect, spyOn, test } from "bun:test";
import { SpawnTimeoutError } from "../helpers/bounded-spawn.ts";
import * as spawnPolicy from "../helpers/spawn-policy.ts";
import { defaultKernelEffects } from "../modules/system/update-orchestrator/kernel-runtime.ts";
import { armKernelActivation } from "../modules/system/update-orchestrator/kernel-stage-job.ts";
import {
	type KernelState,
	KernelUpdateError,
} from "../modules/system/update-orchestrator/kernel-state.ts";
import {
	admitAndPrepareStreamStart,
	checkUpdatesNow,
	getOrchestratorState,
	getOrchestratorWireState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";
import {
	kernelCapabilities,
	kernelOverlay,
	kernelRecord,
	kernelState,
} from "./helpers/kernel-update-fixture.ts";
import { fakeDeps } from "./helpers/orchestrator-runtime-harness.ts";
import { setup as setupOs } from "./helpers/os-agent-runtime-harness.ts";

useSessionOwnerForFile();
afterEach(resetOrchestratorRuntimeForTest);
test("real runtime routes scoped kernel install, continues local staging during Go Live, and arms only confirmed staging", async () => {
	let record: KernelState | null = null;
	let attempt = kernelState.attempt;
	let running = false;
	let osStages = 0;
	let mirrors = 0;
	const arms: boolean[] = [];
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			loadCapabilities: async () => kernelCapabilities,
			isUpdateAdmissionReady: async () => true,
			stageOs: async () => {
				osStages++;
			},
			// No RAUC install waits for activation: the host is never asked.
			readStagedActivation: async () => "consumed" as const,
			startSlotSync: async () => {
				mirrors++;
			},
			readRootSlots: async () => [
				{
					name: "rootfs.0",
					bootname: "A",
					state: "booted",
					bootStatus: "good",
					version: "2026.10.0",
					lastSyncedAt: null,
				},
			],
			kernel: {
				...defaultKernelEffects,
				discover: async () => kernelRecord,
				readState: async () => record,
				readBooted: async () => ({
					...kernelRecord,
					version: "7.2.0-ceralive1",
				}),
				readOverlay: async () => ({ ...kernelOverlay, attempt }),
				ensureHealthyState: async () => {},
				download: async () => "/var/tmp/fixture/kernel.deb",
				launch: async (value) => {
					attempt = value.id;
					running = true;
				},
				inspect: async () =>
					running ? { kind: "running" } : { kind: "terminal", exitCode: 0 },
				arm: async (now) => {
					arms.push(now);
				},
				removeDownload: async () => {},
				acknowledge: () => {},
				notify: () => true,
			},
		}),
	);
	setOrchestratorStateForTest(initialOrchestratorState(0));
	expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
		started: true,
	});
	expect(getOrchestratorState().phase).toBe("kernel-staging");
	expect(await admitAndPrepareStreamStart()).toEqual({ allowed: true });
	expect(await installUpdatesNow()).toEqual({ started: false, reason: "busy" });
	expect(osStages).toBe(0);
	expect(mirrors).toBe(0);
	running = false;
	record = {
		...kernelState,
		attempt,
		timestamps: { staged: new Date(1_000_000).toISOString() },
	};
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("kernel-staged");
	expect(arms).toEqual([false]);
	expect(mirrors).toBe(0);
});
test("Check for updates asks for the system image although the kernel cannot be read", async () => {
	let manifestReads = 0;
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			loadCapabilities: async () => ({
				...kernelCapabilities,
				features: [...kernelCapabilities.features, "rauc-verity-streaming"],
			}),
			isUpdateAdmissionReady: async () => true,
			checkOsManifest: async () => {
				manifestReads++;
				return {
					available: false,
					rateLimited: false,
					failed: false,
					reason: "",
				};
			},
			kernel: {
				...defaultKernelEffects,
				discover: async () => {
					throw new KernelUpdateError("kernel_identity_mismatch");
				},
				readState: async () => null,
				ensureHealthyState: async () => {},
			},
		}),
	);
	setOrchestratorStateForTest(initialOrchestratorState(0));
	expect(await checkUpdatesNow()).toEqual({ started: true });
	expect(manifestReads).toBe(1);
});
/** A kernel staged more than seven days ago, so the next tick forces its arm. */
async function stagedLongAgo(arm: (now: boolean) => Promise<void>) {
	let record: KernelState | null = null;
	let attempt = kernelState.attempt;
	let running = false;
	const arms: boolean[] = [];
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			loadCapabilities: async () => kernelCapabilities,
			isUpdateAdmissionReady: async () => true,
			// No RAUC install waits for activation: the host is never asked.
			readStagedActivation: async () => "consumed" as const,
			readRootSlots: async () => [
				{
					name: "rootfs.0",
					bootname: "A",
					state: "booted",
					bootStatus: "good",
					version: "2026.10.0",
					lastSyncedAt: null,
				},
			],
			kernel: {
				...defaultKernelEffects,
				discover: async () => kernelRecord,
				readState: async () => record,
				readBooted: async () => ({
					...kernelRecord,
					version: "7.2.0-ceralive1",
				}),
				readOverlay: async () => ({ ...kernelOverlay, attempt }),
				ensureHealthyState: async () => {},
				download: async () => "/var/tmp/fixture/kernel.deb",
				launch: async (value) => {
					attempt = value.id;
					running = true;
				},
				inspect: async () =>
					running ? { kind: "running" } : { kind: "terminal", exitCode: 0 },
				arm: async (now) => {
					arms.push(now);
					await arm(now);
				},
				removeDownload: async () => {},
				acknowledge: () => {},
				notify: () => true,
			},
		}),
	);
	setOrchestratorStateForTest(initialOrchestratorState(0));
	expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
		started: true,
	});
	running = false;
	record = {
		...kernelState,
		attempt,
		timestamps: {
			staged: new Date(1_000_000 - 8 * 24 * 60 * 60_000).toISOString(),
		},
	};
	return arms;
}

test("a forced kernel arm that times out and systemd later confirms holds Start for a restart", async () => {
	// Given a kernel staged more than seven days ago whose arm client times out.
	const arms = await stagedLongAgo(async () => {
		throw new SpawnTimeoutError("arm");
	});
	// When the forced arm runs and the unit is then reported finished.
	const probe = spyOn(spawnPolicy, "spawnWithTimeout").mockResolvedValue({
		exitCode: 0,
		stderr: "",
		stdout:
			"Job=0\nActiveState=inactive\nSubState=dead\nExecMainCode=1\nExecMainStatus=0\nResult=success\n",
	});
	try {
		await runOrchestratorTick().catch(() => {});
		await Bun.sleep(2);
		expect(
			probe.mock.calls.some(
				([args]) =>
					args[1] === "show" && args.includes("ceralive-rauc-arm@now.service"),
			),
		).toBe(true);
	} finally {
		probe.mockRestore();
	}
	// Then Start and the pushed state both say a restart is needed.
	expect(arms).toEqual([true]);
	expect(await admitAndPrepareStreamStart()).toMatchObject({
		allowed: false,
		restartRequired: true,
	});
	expect(getOrchestratorWireState().startAwaitsRestart).toBe(true);
});
test.each([
	["a refused forced kernel arm asks for no restart", 1],
	["a completed forced kernel arm holds Start for a restart", 0],
] as const)("%s", async (_, exitCode) => {
	// Given the real arm, and systemd still reporting the unit's earlier success.
	const systemd = spyOn(spawnPolicy, "spawnWithTimeout").mockImplementation(
		async (args) =>
			args[1] === "start"
				? { exitCode, stderr: "", stdout: "" }
				: {
						exitCode: 0,
						stderr: "",
						stdout:
							"Job=0\nActiveState=inactive\nSubState=dead\nExecMainCode=1\nExecMainStatus=0\nResult=success\n",
					},
	);
	try {
		const arms = await stagedLongAgo(armKernelActivation);
		// When the forced arm runs.
		await runOrchestratorTick().catch(() => {});
		await Bun.sleep(2);
		expect(arms).toEqual([true]);
	} finally {
		systemd.mockRestore();
	}
	// Then only an arm that ran leaves Start waiting for the restart.
	const armed = exitCode === 0;
	expect(getOrchestratorWireState().startAwaitsRestart ?? false).toBe(armed);
	expect((await admitAndPrepareStreamStart()).allowed).toBe(!armed);
});
test("real runtime surfaces OS kernel downgrade as the named refusal", async () => {
	setupOs({
		stageOs: async () => {
			throw new KernelUpdateError("os_kernel_downgrade");
		},
	});
	expect(await installUpdatesNow()).toEqual({
		started: false,
		reason: "not_available",
	});
	expect(getOrchestratorState()).toMatchObject({
		phase: "idle",
		failureReason: "os_kernel_downgrade",
	});
});
