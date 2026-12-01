import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statusResponseSchema } from "@ceraui/rpc";
import type { UpdateState } from "@ceraui/rpc/schemas";
import * as spawnPolicy from "../helpers/spawn-policy.ts";
import { SpawnTimeoutError } from "../helpers/spawn-policy.ts";
import * as events from "../modules/events/emit.ts";
import { buildAptAllInstallArgs } from "../modules/system/apt-all-packages.ts";
import type { AptReachability } from "../modules/system/apt-reachability.ts";
import { softwareUpdateOutputPaths } from "../modules/system/software-update-output.ts";
import * as transaction from "../modules/system/software-update-process.ts";
import {
	DetachedAptLaunchRefusedError,
	DetachedAptServiceAlreadyExistsError,
	type DetachedAptUpgradeDeps,
	runDetachedAptAll,
	runDetachedAptUpgrade,
} from "../modules/system/software-update-process.ts";
import {
	DetachedAptServiceCommandError,
	SOFTWARE_UPDATE_UNIT,
} from "../modules/system/software-update-service-contract.ts";
import {
	getUpdateState,
	isUpdating,
	runUpdateDiscoveryAndReport,
	setAptReachabilityProbeForTest,
	setDelayedStartTimerForTest,
	startSoftwareUpdate,
	takePackageLaunchRefusal,
	triggerManualUpdateCheck,
} from "../modules/system/software-updates.ts";
import { DownloadPausedLedger } from "../modules/system/update-orchestrator/download-paused-ledger.ts";
import { DownloadPausedNotices } from "../modules/system/update-orchestrator/download-paused-notices.ts";
import { resumeOrchestratorState } from "../modules/system/update-orchestrator/resume.ts";
import {
	admitAndPrepareStreamStart,
	getOrchestratorState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import * as notifications from "../modules/ui/notifications.ts";
import {
	fakeDeps,
	quarantineDirs,
	testQuarantine,
} from "./helpers/orchestrator-runtime-harness.ts";
import { updateHarness } from "./software-updates-preflight-harness.ts";

/*
  A launch that ends before its unit is submitted to systemd never ran the
  install transaction: the unit-name probe (`systemctl show`) timed out or found
  the name taken, or the output files could not be prepared. That used to
  settle like apt's own failure: the wire said `failed`, the orchestrator
  recorded DOWNLOAD_FAILED, and the persisted `failed` phase waited for an
  operator reset, across reboots. Everything from `systemd-run` on can have
  created the unit, so it stays a failure. The refusal belongs to the launch
  the orchestrator started, never to whatever the wire shows when it looks.
*/

const realRunUpgrade = transaction.runDetachedAptUpgrade;
const fixtureDirs: string[] = [];
// Notices are not this suite's subject: none reach the process-wide store.
let notices: ReturnType<
	typeof spyOn<typeof notifications, "notificationBroadcast">
>;

// Nor does the process-wide event history.
let emitted: ReturnType<typeof spyOn<typeof events, "emitEvent">>;

beforeEach(() => {
	notices = spyOn(notifications, "notificationBroadcast").mockImplementation(
		() => {},
	);
	emitted = spyOn(events, "emitEvent").mockImplementation(() => undefined);
});

afterEach(() => {
	notices.mockRestore();
	emitted.mockRestore();
	resetOrchestratorRuntimeForTest();
	for (const dir of [...quarantineDirs.splice(0), ...fixtureDirs.splice(0)])
		rmSync(dir, { recursive: true, force: true });
});

const failureNotices = () =>
	notices.mock.calls.filter(([id]) => id === "ceralive_update_failed");

const showTimeout = () =>
	new SpawnTimeoutError(
		`systemctl show ${SOFTWARE_UPDATE_UNIT} --property=Id,LoadState --no-pager`,
	);

/** A systemd with one unit name, and what it was asked to do. */
function fakeSystemd(options: { readonly aptExit?: number } = {}) {
	let unit: "absent" | "running" | "finished" = "absent";
	let inspectError: (() => Error) | null = null;
	let startError: (() => Error) | null = null;
	let outputError: Error | null = null;
	const submitted: (readonly string[])[] = [];
	const cleanups: string[] = [];
	const deps: DetachedAptUpgradeDeps = {
		outputPaths: softwareUpdateOutputPaths(),
		prepareOutput: async () => {
			if (outputError) throw outputError;
		},
		start: async (argv) => {
			submitted.push(argv);
			if (startError) throw startError();
			unit = "running";
		},
		inspect: async () => {
			if (inspectError) throw inspectError();
			if (unit === "absent") return { kind: "absent" };
			if (unit === "running") return { kind: "running" };
			return {
				kind: "finished",
				exitCode: options.aptExit ?? 100,
				cleanup: "reset-failed",
			};
		},
		cleanup: async (state) => {
			cleanups.push(state.cleanup);
			unit = "absent";
		},
		readOutput: async (_path, offset) => ({
			bytes: new Uint8Array(),
			nextOffset: offset,
		}),
		// apt finishes on the observer's first poll.
		sleep: async () => {
			if (unit === "running") unit = "finished";
		},
	};
	return {
		deps,
		submitted,
		cleanups,
		failInspect: (error: (() => Error) | null) => {
			inspectError = error;
		},
		failStart: (error: (() => Error) | null) => {
			startError = error;
		},
		failOutput: (error: Error | null) => {
			outputError = error;
		},
		/** A transaction someone else started under the name. */
		occupy: () => {
			unit = "running";
		},
		release: () => {
			unit = "absent";
		},
	};
}
type FakeSystemd = ReturnType<typeof fakeSystemd>;

const handlers = { onStdout: () => {}, onStderr: () => {} };
const directArgs = [
	"-y",
	"-o",
	"Dpkg::Options::=--force-confdef",
	"-o",
	"Dpkg::Options::=--force-confold",
	"install",
	"srtla",
];
const allArgs = buildAptAllInstallArgs(
	[{ name: "ceralive-device", version: "2026.11.6" }],
	"any",
);
const launchers = [
	[
		"capable",
		(deps: DetachedAptUpgradeDeps) =>
			runDetachedAptAll(allArgs, "any", handlers, deps),
	],
	[
		"legacy",
		(deps: DetachedAptUpgradeDeps) =>
			runDetachedAptUpgrade(directArgs, handlers, deps),
	],
] as const;
const causes = [
	[
		"the unit-name probe times out",
		(s: FakeSystemd) => s.failInspect(showTimeout),
		SpawnTimeoutError,
	],
	[
		"a transaction already holds the name",
		(s: FakeSystemd) => s.occupy(),
		DetachedAptServiceAlreadyExistsError,
	],
	[
		"the output files cannot be prepared",
		(s: FakeSystemd) => s.failOutput(new Error("EROFS: read-only file system")),
		Error,
	],
] as const;

// ─── the launcher: what ends before the submission ────────────────────────

for (const [kind, launch] of launchers)
	test.each(causes)(
		`a ${kind} launch whose %s is refused before systemd-run`,
		async (_name, arrange, cause) => {
			// Given a launch preparation that cannot finish.
			const systemd = fakeSystemd();
			arrange(systemd);
			// When the unit is launched.
			const refusal = await launch(systemd.deps).catch(
				(error: unknown) => error,
			);
			// Then it is a refusal naming its cause, and nothing reached systemd.
			expect(refusal).toBeInstanceOf(DetachedAptLaunchRefusedError);
			expect((refusal as DetachedAptLaunchRefusedError).cause).toBeInstanceOf(
				cause,
			);
			expect(systemd.submitted).toEqual([]);
		},
	);

test.each([
	[
		"systemd refuses the submission",
		() =>
			new DetachedAptServiceCommandError(
				["systemd-run", `--unit=${SOFTWARE_UPDATE_UNIT}`],
				1,
				`Failed to start transient service unit: Unit ${SOFTWARE_UPDATE_UNIT} was already loaded or has a fragment file.`,
			),
	],
	["systemd-run times out", () => new SpawnTimeoutError("systemd-run")],
] as const)(
	"a launch that reached systemd-run is never a refusal: %s",
	async (_name, failure) => {
		// Given a submission that fails once it was made (the unit may exist).
		const systemd = fakeSystemd();
		const thrown = failure();
		systemd.failStart(() => thrown);
		// When the unit is launched.
		const outcome = runDetachedAptAll(allArgs, "any", handlers, systemd.deps);
		// Then it rejects with the submission's own error, as before.
		await expect(outcome).rejects.toBe(thrown);
		expect(systemd.submitted).toHaveLength(1);
	},
);

// ─── the orchestrator: back to the queue, nothing persisted as failed ─────

async function orchestratedInstall(systemd: FakeSystemd) {
	const h = await updateHarness();
	spyOn(transaction, "runDetachedAptUpgrade").mockImplementation(
		(args, watched) => realRunUpgrade(args, watched, systemd.deps),
	);
	const persisted: string[] = [];
	const quarantine = testQuarantine();
	const root = mkdtempSync(join(tmpdir(), "launch-refused-notices-"));
	fixtureDirs.push(root);
	let stops = 0;
	const deps = fakeDeps({
		quarantine,
		startPackageInstall: (ticket) => startSoftwareUpdate(undefined, ticket),
		getPackageInstallWireState: getUpdateState,
		// The launch records where it ran; a refusal must not keep that.
		readPackageAttempt: async () => ({ bootId: "boot-1", slot: "a" }),
		isIdle: async () => false,
		stopPackageInstallUnit: async () => {
			stops++;
		},
		downloadNotices: new DownloadPausedNotices({
			ledger: new DownloadPausedLedger(join(root, "download-notices.json")),
			publish: () => {},
			clear: () => {},
			report: () => undefined,
		}),
	});
	const persist = deps.persist;
	setOrchestratorRuntimeDepsForTest({
		...deps,
		persist: (state) => {
			persisted.push(state.phase);
			persist(state);
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "awaiting-idle",
	});
	// Queued outside the idle window: the tick loads the boot provenance and
	// launches nothing; the owner's Install now does.
	await runOrchestratorTick();
	return {
		h,
		persisted,
		quarantine,
		stops: () => stops,
		wireFrames: () =>
			h.frames
				.map((frame) => statusResponseSchema.parse(frame).update_state)
				.filter((state) => state !== undefined),
	};
}

test("a systemctl show timeout during preparation leaves the install queued, not failed", async () => {
	// Given an install whose unit-name probe times out after it was accepted.
	const systemd = fakeSystemd();
	systemd.failInspect(showTimeout);
	const { h, persisted, quarantine, wireFrames } =
		await orchestratedInstall(systemd);
	await using _h = h;
	// When the owner installs and the orchestrator observes the outcome.
	expect(await installUpdatesNow()).toEqual({ started: true });
	expect(getOrchestratorState().phase).toBe("downloading");
	expect(getOrchestratorState().packageAttempt).toEqual({
		bootId: "boot-1",
		slot: "a",
	});
	const plan = await quarantine.readPending();
	await h.check();
	// Then the device reported it as retryable, with no failure notice.
	expect(wireFrames()).toContainEqual(
		expect.objectContaining({ kind: "failed", retryable: true }),
	);
	expect(failureNotices()).toEqual([]);
	// And the overlay cleared without a finished install's result, so no tab
	// announces a failure.
	const refusedFrames = h.frames
		.map((frame) => statusResponseSchema.parse(frame))
		.filter((frame) => frame.update_state?.kind === "failed");
	expect(refusedFrames.length).toBeGreaterThan(0);
	for (const frame of refusedFrames) expect(frame.updating ?? null).toBeNull();
	await runOrchestratorTick();
	// And the install waits in the queue again, with nothing persisted as
	// failed, no provenance kept, and the offer back on the wire.
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
	expect(getOrchestratorState().failureReason).toBeNull();
	expect(getOrchestratorState().packageAttempt).toBeUndefined();
	expect(persisted).not.toContain("failed");
	expect(getUpdateState().kind).toBe("available");
	expect(systemd.submitted).toEqual([]);
	// And once systemd answers, the retry launches the unit with the plan it
	// recorded from the offer.
	systemd.failInspect(null);
	h.next();
	expect(await installUpdatesNow()).toEqual({ started: true });
	expect(await quarantine.readPending()).toEqual(plan);
	expect(plan.length).toBeGreaterThan(0);
	await h.check();
	expect(systemd.submitted).toHaveLength(1);
});

test("a name taken by another start after admission refuses retryably, and the retry never launches over it", async () => {
	// Given a transaction that takes the unit name after the install was admitted.
	const systemd = fakeSystemd();
	const { h, persisted } = await orchestratedInstall(systemd);
	await using _h = h;
	expect(await installUpdatesNow()).toEqual({ started: true });
	systemd.occupy();
	// When the launch meets it.
	await h.check();
	await runOrchestratorTick();
	// Then nothing was submitted or cleaned up under its name, nothing failed,
	// and the install is queued again.
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
	expect(persisted).not.toContain("failed");
	expect(systemd.submitted).toEqual([]);
	expect(systemd.cleanups).toEqual([]);
	// And a retry while it still runs is refused the same way.
	h.next();
	expect(await installUpdatesNow()).toEqual({ started: true });
	await h.check();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
	expect(systemd.submitted).toEqual([]);
	// Once that unit is gone, the retry launches.
	systemd.release();
	h.next();
	expect(await installUpdatesNow()).toEqual({ started: true });
	await h.check();
	expect(systemd.submitted).toHaveLength(1);
});

test("a stream start after a settled refusal stops nothing under the name", async () => {
	// Given a refused launch whose name another transaction holds, not yet polled.
	const systemd = fakeSystemd();
	const { h, stops } = await orchestratedInstall(systemd);
	await using _h = h;
	expect(await installUpdatesNow()).toEqual({ started: true });
	systemd.occupy();
	await h.check();
	expect(getOrchestratorState().phase).toBe("downloading");
	// When a stream starts.
	const admission = await admitAndPrepareStreamStart();
	// Then the refusal settles first: the stream goes ahead, and the unit that
	// holds the name is not this install's to stop.
	expect(admission).toEqual({ allowed: true });
	expect(stops()).toBe(0);
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
});

test("a refusal that settles while the stream start probes the commit stage stops nothing", async () => {
	// Given an install this orchestrator launched, still downloading.
	let refused = false;
	let stops = 0;
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine: testQuarantine(),
			getPackageInstallWireState: () => ({
				kind: "downloading",
				progress: { total: 0, downloading: 0, unpacking: 0, setting_up: 0 },
			}),
			takePackageLaunchRefusal: () => refused,
			// The launch is refused while the probe waits.
			isCommitStageRunning: async () => {
				refused = true;
				return false;
			},
			stopPackageInstallUnit: async () => {
				stops++;
			},
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	expect(await installUpdatesNow()).toEqual({ started: true });
	// When a stream starts.
	const admission = await admitAndPrepareStreamStart();
	// Then the refusal seen after the probe settles the launch, and the unit
	// that holds the name is not stopped.
	expect(admission).toEqual({ allowed: true });
	expect(stops).toBe(0);
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
});

test("a refusal the tick takes while the stream probes the commit stage stops nothing", async () => {
	// Given a refused launch the stream start has not seen yet.
	let taken = false;
	let stops = 0;
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine: testQuarantine(),
			getPackageInstallWireState: () => ({
				kind: "downloading",
				progress: { total: 0, downloading: 0, unpacking: 0, setting_up: 0 },
			}),
			takePackageLaunchRefusal: () => {
				if (taken) return false;
				taken = probing;
				return taken;
			},
			// The tick takes the refusal while the stream's probe waits.
			isCommitStageRunning: async () => {
				probing = true;
				await runOrchestratorTick();
				return false;
			},
			stopPackageInstallUnit: async () => {
				stops++;
			},
		}),
	);
	let probing = false;
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	expect(await installUpdatesNow()).toEqual({ started: true });
	// When a stream starts.
	const admission = await admitAndPrepareStreamStart();
	// Then it decides on the requeued install and stops nothing.
	expect(taken).toBe(true);
	expect(admission).toEqual({ allowed: true });
	expect(stops).toBe(0);
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
});

test("a stream start that meets the tick settling a refusal waits for it", async () => {
	// Given a refusal the tick is settling, its pending list still clearing.
	const cleared = Promise.withResolvers<void>();
	const quarantine = testQuarantine();
	let clearing = 0;
	quarantine.clearPending = () => {
		clearing++;
		return cleared.promise;
	};
	let stops = 0;
	let refused = false;
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine,
			getPackageInstallWireState: () => ({
				kind: "downloading",
				progress: { total: 0, downloading: 0, unpacking: 0, setting_up: 0 },
			}),
			takePackageLaunchRefusal: () => {
				const once = refused;
				refused = false;
				return once;
			},
			stopPackageInstallUnit: async () => {
				stops++;
			},
			// Outside the idle window: the queued install waits for Install now.
			isIdle: async () => false,
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	quarantine.savePending = async () => {};
	expect(await installUpdatesNow()).toEqual({ started: true });
	refused = true;
	const tick = runOrchestratorTick();
	// The tick has taken the refusal and is clearing its plan.
	for (let i = 0; i < 200 && clearing === 0; i++) await Bun.sleep(1);
	expect(clearing).toBe(1);
	// When a stream starts meanwhile.
	const admission = admitAndPrepareStreamStart();
	let answered = false;
	void admission.then(() => {
		answered = true;
	});
	await Bun.sleep(5);
	// Then it waits for that settlement,
	expect(answered).toBe(false);
	cleared.resolve();
	// and stops nothing.
	expect(await admission).toEqual({ allowed: true });
	await tick;
	// One settlement: the stream start joined the tick's.
	expect(clearing).toBe(1);
	expect(stops).toBe(0);
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
});

test("a stream start during the refused launch's cache cleanup stops nothing", async () => {
	// Given a refused launch whose name another transaction holds.
	const systemd = fakeSystemd();
	const { h, stops, wireFrames } = await orchestratedInstall(systemd);
	await using _h = h;
	expect(await installUpdatesNow()).toEqual({ started: true });
	systemd.occupy();
	// When a stream starts while the monitor still cleans the archive cache.
	let admission: Awaited<ReturnType<typeof admitAndPrepareStreamStart>> | null =
		null;
	// The first clean is the space preflight's, before the launch; the second
	// is the monitor's, after the refusal.
	let cleans = 0;
	h.beforeClean = async () => {
		if (++cleans === 2) admission = await admitAndPrepareStreamStart();
	};
	// No terminal frame comes (the refusal was taken), so wait for the monitor.
	void h.check();
	for (let i = 0; i < 200 && (admission === null || isUpdating()); i++)
		await Bun.sleep(5);
	await runOrchestratorTick();
	// Then the refusal was already known: the stream goes ahead, nothing is
	// stopped, and the install is queued again with the offer on the wire.
	expect(admission).toEqual({ allowed: true });
	expect(stops()).toBe(0);
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
	expect(getUpdateState().kind).toBe("available");
	expect(wireFrames().some((state) => state.kind === "failed")).toBe(false);
});

test("a launch that replaced the probed one during the probe is decided afresh", async () => {
	// Given a launch whose probe sees a launch the tick then replaces.
	let stops = 0;
	let probes = 0;
	let takenOnce = false;
	let wire: UpdateState = {
		kind: "downloading",
		progress: { total: 0, downloading: 0, unpacking: 0, setting_up: 0 },
	};
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine: testQuarantine(),
			getPackageInstallWireState: () => wire,
			// The first launch is refused once, while its probe waits.
			takePackageLaunchRefusal: () => {
				if (probes !== 1 || takenOnce) return false;
				takenOnce = true;
				return true;
			},
			isCommitStageRunning: async () => {
				probes++;
				if (probes === 1) {
					// The tick takes the refusal and relaunches, now committing.
					await runOrchestratorTick();
					await installUpdatesNow();
					wire = {
						kind: "installing",
						progress: { total: 1, downloading: 1, unpacking: 1, setting_up: 0 },
					};
				}
				return false;
			},
			stopPackageInstallUnit: async () => {
				stops++;
			},
			isIdle: async () => false,
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	expect(await installUpdatesNow()).toEqual({ started: true });
	// When a stream starts.
	const admission = await admitAndPrepareStreamStart();
	// Then the new launch, whose wire says dpkg runs, is not stopped.
	expect(stops).toBe(0);
	expect(admission.allowed).toBe(false);
});

test("a refused launch whose plan cannot be cleared is queued again only once it is", async () => {
	// Given a refused launch whose pending list cannot be cleared yet.
	const quarantine = testQuarantine();
	let clearFails = true;
	quarantine.clearPending = async () => {
		if (clearFails) throw new Error("EIO");
	};
	quarantine.savePending = async () => {};
	let refused = false;
	let stops = 0;
	let launches = 0;
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine,
			getPackageInstallWireState: () => ({
				kind: "downloading",
				progress: { total: 0, downloading: 0, unpacking: 0, setting_up: 0 },
			}),
			takePackageLaunchRefusal: () => {
				const once = refused;
				refused = false;
				return once;
			},
			startPackageInstall: () => {
				launches++;
				return { started: true };
			},
			stopPackageInstallUnit: async () => {
				stops++;
			},
			isIdle: async () => false,
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	expect(await installUpdatesNow()).toEqual({ started: true });
	refused = true;
	// When the tick settles it while the list stays on disk.
	await runOrchestratorTick();
	// Then it is not queued again: the phase stays `downloading`, so a restart
	// now resumes it as an interrupted download (unit gone: a fresh check).
	expect(getOrchestratorState().phase).toBe("downloading");
	expect(await installUpdatesNow()).toEqual({
		started: false,
		reason: "busy",
	});
	// And a stream start still stops nothing for it.
	expect(await admitAndPrepareStreamStart()).toEqual({ allowed: true });
	expect(stops).toBe(0);
	// Once the list is cleared, the next tick queues the install again.
	clearFails = false;
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
	expect(await installUpdatesNow()).toEqual({ started: true });
	expect(launches).toBe(2);
});

test("a restart while a refused plan stays on disk resumes to a fresh check", async () => {
	// Given the persisted `downloading` of a refused launch, its unit proven gone.
	const persisted = {
		...initialOrchestratorState(0),
		phase: "downloading" as const,
		enteredAt: 10,
	};
	// When CeraUI starts again.
	const resumed = await resumeOrchestratorState(persisted, {
		recoverSoftwareUpdateIfRunning: async () => false,
		lastInstallUnitVerdict: () => "absent",
		getUpdateState: () => ({ kind: "idle" }),
		now: () => 50,
	});
	// Then it goes to `idle` with the package check due: the next launch comes
	// from a fresh offer, which saves its own plan.
	expect(resumed.phase).toBe("idle");
	expect(resumed.packageCheck.nextAttemptAt).toBe(50);
});
test("a commit stage under the name still refuses the stream after a settled refusal", async () => {
	// Given a refused launch whose name another transaction holds, in dpkg.
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine: testQuarantine(),
			takePackageLaunchRefusal: () => true,
			isCommitStageRunning: async () => true,
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	expect(await installUpdatesNow()).toEqual({ started: true });
	// When a stream starts.
	const admission = await admitAndPrepareStreamStart();
	// Then the commit guard holds, as for any install in that window.
	expect(admission.allowed).toBe(false);
});

// A Packages card start that waits for a discovery in flight, its commands
// answered here (nothing reaches the host), its timer held by the test.
async function waitingCardStart(systemd: FakeSystemd) {
	spyOn(transaction, "runDetachedAptUpgrade").mockImplementation(
		(args, watched) => realRunUpgrade(args, watched, systemd.deps),
	);
	const spawned: string[][] = [];
	const spawn = spyOn(spawnPolicy, "spawnWithTimeout").mockImplementation(
		async (argv) => {
			spawned.push([...argv]);
			return {
				exitCode: 1,
				stdout:
					"The following packages will be upgraded:\n  cerastream\n1 upgraded, 0 newly installed, 0 to remove.\nNeed to get 4 kB of archives.\n",
				stderr: "",
			};
		},
	);
	let fire: (() => void) | undefined;
	setDelayedStartTimerForTest({
		set: (run) => {
			fire = run;
			return 1;
		},
		clear: () => {
			fire = undefined;
		},
	});
	const discovery = Promise.withResolvers<AptReachability>();
	setAptReachabilityProbeForTest(() => discovery.promise);
	const discovered = runUpdateDiscoveryAndReport();
	expect(startSoftwareUpdate()).toEqual({ started: true });
	return {
		spawned,
		async discover() {
			discovery.resolve({
				ipv4: "ok",
				ipv6: "ok",
				used: "any",
				verdict: "any",
				detail: [],
			});
			await discovered;
		},
		fire: () => fire?.(),
		restore() {
			spawn.mockRestore();
			setDelayedStartTimerForTest(null);
		},
	};
}

test("on an image without its own apt source, a ticketed start never joins a start waiting for discovery", async () => {
	// Given a Packages card start that waits for a discovery in flight.
	await using h = await updateHarness();
	const systemd = fakeSystemd();
	systemd.failInspect(showTimeout);
	const card = await waitingCardStart(systemd);
	try {
		// When the orchestrator starts its own install meanwhile, it is refused
		// (it would hold a ticket the joined launch never records),
		const ticket = {};
		expect(startSoftwareUpdate(undefined, ticket)).toEqual({
			started: false,
			reason: "already_updating",
		});
		// while another ticketless start still joins that same install.
		expect(startSoftwareUpdate()).toEqual({ started: true });
		await card.discover();
		// And when that launch is refused before systemd-run, the refusal is
		// the card's plain failure, and no ticket holds one.
		card.fire();
		await h.check();
		expect(takePackageLaunchRefusal(ticket)).toBe(false);
		expect(getUpdateState()).toMatchObject({ kind: "failed" });
		expect(getUpdateState()).not.toHaveProperty("retryable");
		expect(systemd.submitted).toEqual([]);
		// Every command the discovery ran was this test's answer.
		expect(card.spawned.length).toBeGreaterThan(0);
	} finally {
		card.restore();
	}
});

test("the orchestrator beside a waiting Packages card start retries later, never stranded in downloading", async () => {
	// Given a Packages card start that waits for a discovery in flight.
	await using h = await updateHarness();
	const systemd = fakeSystemd();
	systemd.failInspect(showTimeout);
	const card = await waitingCardStart(systemd);
	const quarantine = testQuarantine();
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine,
			startPackageInstall: (ticket) => startSoftwareUpdate(undefined, ticket),
			getPackageInstallWireState: getUpdateState,
			// Outside the idle window: only Install now launches.
			isIdle: async () => false,
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	try {
		// When the owner installs through the orchestrator meanwhile, it does
		// not launch: the install stays queued.
		expect(await installUpdatesNow()).toEqual({
			started: false,
			reason: "busy",
		});
		expect(getOrchestratorState().phase).toBe("awaiting-idle");
		// The card's launch is refused before systemd-run, and its recheck
		// clears that plain failure before the orchestrator looks.
		await card.discover();
		card.fire();
		await h.check();
		expect(triggerManualUpdateCheck()).toBe(true);
		await runOrchestratorTick();
		// Then the orchestrator is not left in `downloading` for a launch that
		// was never its own.
		expect(getOrchestratorState().phase).toBe("awaiting-idle");
		// And once systemd answers, its retry launches the unit.
		systemd.failInspect(null);
		h.next();
		expect(await installUpdatesNow()).toEqual({ started: true });
		await h.check();
		expect(systemd.submitted).toHaveLength(1);
	} finally {
		card.restore();
	}
});

test("a check that clears the wire first does not strand the refused launch", async () => {
	// Given a refused launch, not yet polled.
	const systemd = fakeSystemd();
	systemd.failInspect(showTimeout);
	const { h, persisted } = await orchestratedInstall(systemd);
	await using _h = h;
	expect(await installUpdatesNow()).toEqual({ started: true });
	await h.check();
	// When the Packages card's check clears the failure off the wire.
	expect(triggerManualUpdateCheck()).toBe(true);
	expect(getUpdateState().kind).not.toBe("failed");
	await runOrchestratorTick();
	// Then the refusal is still this launch's, and it is queued again.
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
	expect(persisted).not.toContain("failed");
});

test("a refusal of a Packages card start is not the orchestrator's launch", async () => {
	// Given an install the orchestrator launched whose apt fails in its unit.
	const systemd = fakeSystemd({ aptExit: 100 });
	const { h } = await orchestratedInstall(systemd);
	await using _h = h;
	expect(await installUpdatesNow()).toEqual({ started: true });
	await h.check();
	expect(getOrchestratorState().phase).toBe("downloading");
	// When, before the orchestrator looks, the Packages card starts one of its
	// own that is refused before systemd-run.
	systemd.failInspect(showTimeout);
	h.next();
	expect(startSoftwareUpdate()).toEqual({ started: true });
	await h.check();
	// Then that start keeps today's failure, with its notice and no retry flag.
	expect(getUpdateState()).toMatchObject({ kind: "failed" });
	expect(getUpdateState()).not.toHaveProperty("retryable");
	expect(failureNotices()).toHaveLength(2);
	await runOrchestratorTick();
	// And the orchestrator's launch, whose apt ran, is recorded as failed.
	expect(getOrchestratorState().phase).toBe("failed");
});

test("a submission systemd refused is still a failed download", async () => {
	// Given a launch whose systemd-run call fails (the unit may exist).
	const systemd = fakeSystemd();
	systemd.failStart(
		() =>
			new DetachedAptServiceCommandError(
				["systemd-run"],
				1,
				"Failed to start transient service unit",
			),
	);
	const { h, persisted } = await orchestratedInstall(systemd);
	await using _h = h;
	expect(await installUpdatesNow()).toEqual({ started: true });
	await h.check();
	await runOrchestratorTick();
	// Then it is recorded as before, with its notice.
	expect(getOrchestratorState().phase).toBe("failed");
	expect(persisted).toContain("failed");
	expect(getUpdateState()).not.toHaveProperty("retryable");
	expect(failureNotices()).toHaveLength(1);
	expect(systemd.submitted).toHaveLength(1);
});

test("a retryable failure seen once the install committed is not a refusal", async () => {
	// Given an install the orchestrator already tracks as committing.
	const quarantine = testQuarantine();
	const recorded: string[] = [];
	quarantine.recordPackageFailure = async (_packages, _attempt, reason) => {
		recorded.push(reason);
	};
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine,
			takePackageLaunchRefusal: () => true,
			getPackageInstallWireState: () => ({
				kind: "failed",
				reason: "The software update did not start: probe",
				retryable: true,
			}),
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "committing",
	});
	// When the wire reports a failure.
	await runOrchestratorTick();
	// Then the committed transaction's failure handling is unchanged.
	expect(getOrchestratorState().phase).toBe("quarantined");
	expect(recorded).toHaveLength(1);
});
