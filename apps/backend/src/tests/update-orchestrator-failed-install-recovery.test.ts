/// <reference types="bun" />
// A package install that failed must not end the search for updates: the failure
// stays in view until the next check, and that check leaves it.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UpdateState } from "@ceraui/rpc/schemas";
import {
	periodicCheckForSoftwareUpdates,
	resetSoftwareUpdateCheckRunner,
	SKIP_RETRY_DELAY_MS,
	setPeriodicUplinkGateForTest,
	setSoftwareUpdateCheckRunner,
} from "../modules/system/software-updates.ts";
import { UpdateQuarantine } from "../modules/system/update-orchestrator/quarantine.ts";
import { reduceOrchestrator } from "../modules/system/update-orchestrator/reducer.ts";
import {
	admitAndPrepareStreamStart,
	checkUpdatesNow,
	getOrchestratorState,
	getOrchestratorWireState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	settleBeforePackagesAction,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import { StoredStateReadError } from "../modules/system/update-orchestrator/stored-state-file.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import { fullDataDisk } from "./helpers/orchestrator-runtime-harness.ts";
import {
	NOW,
	runtimeFixture,
} from "./helpers/os-unlaunched-runtime-fixture.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const fixtures: ReturnType<typeof runtimeFixture>[] = [];
afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

const offer = (version: string): UpdateState => ({
	kind: "available",
	identity: { version, packages: ["modemmanager"] },
	package_count: 1,
	actionable_count: 1,
	packages: [
		{ name: "modemmanager", version, available: version, actionable: true },
	],
});

// The apt unit ran and failed, either before the orchestrator saw it install
// anything or while it did.
const failures = [
	{ step: "download", phase: "failed" },
	{ step: "install", phase: "quarantined" },
] as const;

async function failedInstall(
	step: (typeof failures)[number]["step"],
	packagesAuto = false,
) {
	const device = {
		now: NOW,
		wire: offer("1.0"),
		packageChecks: 0,
		imageChecks: 0,
		installs: 0,
		diskFull: false,
	};
	const fixture = runtimeFixture({
		now: () => device.now,
		runPackageCheck: async () => {
			device.packageChecks++;
			return null;
		},
		checkOsManifest: async () => {
			device.imageChecks++;
			return {
				available: false,
				rateLimited: false,
				failed: false,
				reason: "",
			};
		},
		getPackageInstallWireState: () => device.wire,
		startPackageInstall: () => {
			device.installs++;
			return { started: true };
		},
		// The fake install has no unit whose name systemd could still hold.
		installUnitFree: async () => true,
		loadSettings: async () => ({
			packagesAuto,
			systemAuto: true,
			schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
			channel: "stable",
			allowPackagesOverCellular: true,
			allowSystemOverCellular: true,
		}),
	});
	fixtures.push(fixture);
	await startUpdateOrchestrator({
		...fixture.deps,
		persist: (state) => {
			if (device.diskFull) throw new Error("ENOSPC: no space left on device");
			fixture.deps.persist(state);
		},
	});
	expect(await checkUpdatesNow()).toEqual({ started: true });
	expect(await installUpdatesNow({ scope: "packages" })).toEqual({
		started: true,
	});
	if (step === "install") {
		device.wire = {
			kind: "installing",
			progress: { downloading: 1, unpacking: 0, setting_up: 0, total: 1 },
		};
		await runOrchestratorTick();
	}
	device.wire = { kind: "failed", reason: "apt-get exited with code 100" };
	await runOrchestratorTick();
	device.wire = offer("2.0");
	Object.assign(device, { packageChecks: 0, imageChecks: 0, installs: 0 });
	return { device, fixture };
}

describe.each([...failures])(
	"an install that failed in the $step step",
	({ step, phase }) => {
		it("stays in view, and the next due system image check still runs", async () => {
			const { device } = await failedInstall(step);
			device.now += MINUTE;
			await runOrchestratorTick();
			expect(getOrchestratorState().phase).toBe(phase);
			expect(device.imageChecks).toBe(0);

			device.now += 13 * HOUR;
			await runOrchestratorTick();
			expect(device.imageChecks).toBe(1);
			expect(getOrchestratorState()).toMatchObject({
				phase: "idle",
				failureReason: null,
			});
		});

		it("does not stop automatic package updates, and does not repeat them at once", async () => {
			const { device } = await failedInstall(step, true);
			device.now += MINUTE;
			await runOrchestratorTick();
			expect(device).toMatchObject({ packageChecks: 0, installs: 0 });

			device.now += 7 * HOUR;
			await runOrchestratorTick();
			expect(device.packageChecks).toBe(1);
			expect(getOrchestratorState().phase).toBe("available");
		});

		it("lets a check be asked for, also after a restart", async () => {
			const { device, fixture } = await failedInstall(step);
			expect(getOrchestratorWireState().can_check_now).toBe(true);

			resetOrchestratorRuntimeForTest();
			await startUpdateOrchestrator(fixture.deps);
			expect(getOrchestratorState().phase).toBe(phase);
			expect(getOrchestratorWireState().can_check_now).toBe(true);
			expect(await checkUpdatesNow()).toEqual({ started: true });
			expect(device).toMatchObject({ packageChecks: 1, imageChecks: 1 });
			expect(getOrchestratorState().phase).toBe("available");
		});
	},
);

// The data disk that made the install fail can still be full at the next check.
describe("a check whose start cannot be saved", () => {
	it.each([
		{ check: "package", packagesAuto: true, runs: { packageChecks: 1 } },
		{ check: "system image", packagesAuto: false, runs: { imageChecks: 1 } },
	])("runs as soon as it can be: $check check", async (due) => {
		const { device } = await failedInstall("install", due.packagesAuto);
		device.now += 13 * HOUR;
		device.diskFull = true;
		await expect(runOrchestratorTick()).rejects.toThrow("ENOSPC");
		await expect(checkUpdatesNow()).rejects.toThrow("ENOSPC");
		expect(device).toMatchObject({ packageChecks: 0, imageChecks: 0 });
		expect(getOrchestratorState().phase).toBe("quarantined");
		expect(getOrchestratorWireState().can_check_now).toBe(true);

		device.diskFull = false;
		await runOrchestratorTick();
		expect(device).toMatchObject(due.runs);
		expect(getOrchestratorState().failureReason).toBeNull();
	});
});

// The device can restart before the failed versions are in the record: the data
// disk was full, or the restart came first.
describe("a failure that is not recorded yet at a restart", () => {
	const PLAN = [{ name: "modemmanager", version: "1.0" }];

	it("holds manual and periodic package actions until startup recovers the plan", async () => {
		const { fixture } = await failedInstall("install");
		resetOrchestratorRuntimeForTest();
		const record = join(dirname(fixture.file), "quarantine.json");
		rmSync(record, { force: true });
		const pins: string[] = [];
		const quarantine = new UpdateQuarantine(record, async (text) => {
			pins.push(text);
		});
		await quarantine.savePending(PLAN);
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const readPlan = quarantine.readPending.bind(quarantine);
		quarantine.readPending = async () => {
			reading.resolve();
			await release.promise;
			return readPlan();
		};
		const startup = startUpdateOrchestrator({ ...fixture.deps, quarantine });
		const timers = spyOn(globalThis, "setTimeout");
		let checks = 0;
		setPeriodicUplinkGateForTest(async () => true);
		setSoftwareUpdateCheckRunner(() => {
			checks++;
			return true;
		});
		try {
			await Promise.race([reading.promise, startup]);
			expect(getOrchestratorState().phase).toBe("quarantined");
			const admitted = await settleBeforePackagesAction();
			periodicCheckForSoftwareUpdates();
			await Bun.sleep(20);
			expect({ admitted, checks }).toEqual({ admitted: false, checks: 0 });
			expect(timers).toHaveBeenCalledWith(
				periodicCheckForSoftwareUpdates,
				SKIP_RETRY_DELAY_MS,
			);
		} finally {
			release.resolve();
			await startup;
			resetSoftwareUpdateCheckRunner();
			setPeriodicUplinkGateForTest(null);
			timers.mockRestore();
		}
		expect(await settleBeforePackagesAction()).toBe(true);
		expect((await quarantine.read()).packages).toEqual(PLAN);
		expect(pins[0]).toContain("Package: modemmanager\nPin: version 1.0\n");
	});

	it.each([
		"the install was last seen running",
		"the failure was seen but could not be recorded",
		"nor can its plan be read at first",
	] as const)("is recorded by the next start: %s", async (before) => {
		const { device, fixture } = await failedInstall("install");
		await fixture.deps.quarantine.savePending(PLAN);
		if (before === "the install was last seen running") {
			const saved = JSON.parse(readFileSync(fixture.file, "utf8"));
			writeFileSync(
				fixture.file,
				JSON.stringify({ ...saved, phase: "committing", failureReason: null }),
			);
			device.wire = { kind: "failed", reason: "apt-get exited with code 100" };
		}
		resetOrchestratorRuntimeForTest();
		const record = join(dirname(fixture.file), "quarantine.json");
		rmSync(record, { force: true });

		// The disk is still full while the device starts.
		const pins: string[] = [];
		const quarantine = new UpdateQuarantine(record, async (text) => {
			pins.push(text);
		});
		const disk = fullDataDisk(quarantine);
		if (before === "nor can its plan be read at first") {
			const readPlan = quarantine.readPending.bind(quarantine);
			quarantine.readPending = async () => {
				if (disk.full) throw new StoredStateReadError("read_failed");
				return readPlan();
			};
		}
		await startUpdateOrchestrator({ ...fixture.deps, quarantine });
		expect(getOrchestratorState().phase).toBe("quarantined");
		expect(await admitAndPrepareStreamStart()).toEqual({ allowed: true });
		await checkUpdatesNow();
		expect(device).toMatchObject({ packageChecks: 0, imageChecks: 1 });

		disk.full = false;
		await runOrchestratorTick();
		expect((await quarantine.read()).packages).toEqual(PLAN);
		expect(await quarantine.readPending()).toEqual([]);
		expect(pins[0]).toContain("Package: modemmanager\nPin: version 1.0\n");
	});

	it("does not hold the package checks back when its plan is damaged", async () => {
		const { device, fixture } = await failedInstall("install");
		resetOrchestratorRuntimeForTest();
		const record = join(dirname(fixture.file), "quarantine.json");
		rmSync(record, { force: true });
		const quarantine = new UpdateQuarantine(record, async () => {});
		await quarantine.savePending(PLAN);
		// Power was lost before its content reached the disk.
		writeFileSync(`${record}.pending`, "");

		await startUpdateOrchestrator({ ...fixture.deps, quarantine });
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(device.packageChecks).toBe(1);
		expect(await quarantine.read()).toMatchObject({
			packages: [],
			failedCommits: [{ reason: "apt-get exited with code 100" }],
		});
		expect(await quarantine.readPending()).toEqual([]);
	});
});

// The record of the failed versions is on /data. The apt pins made from it are
// on the system slot, which a system update replaces.
describe("the failed versions on a new system image", () => {
	async function newSystemImage(
		failing = { writes: 0 },
		phase: "idle" | "available" = "idle",
	) {
		const done: string[] = [];
		const fixture = runtimeFixture({
			now: () => NOW,
			runPackageCheck: async () => {
				done.push("package check");
				return null;
			},
			installUnitFree: async () => true,
			startPackageInstall: () => {
				done.push("install");
				return { started: true };
			},
		});
		fixtures.push(fixture);
		fixture.deps.persist({ ...initialOrchestratorState(NOW), phase });
		const record = `${fixture.file}.quarantine`;
		await new UpdateQuarantine(record, async () => {}).recordPackageFailure([
			{ name: "modemmanager", version: "1.0" },
		]);
		const quarantine = new UpdateQuarantine(record, async (text) => {
			if (failing.writes > 0) {
				failing.writes--;
				throw new Error("systemd-run: unit refused");
			}
			done.push(text);
		});
		await startUpdateOrchestrator({ ...fixture.deps, quarantine });
		return done;
	}
	const PINS = "Package: modemmanager\nPin: version 1.0\nPin-Priority: -1\n\n";

	it("are blocked at the start, before anything looks for packages", async () => {
		const done = await newSystemImage();
		expect(done).toEqual([PINS]);
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(done).toEqual([PINS, "package check"]);
	});

	it("hold the package check back as long as they cannot be blocked", async () => {
		// Once at the start, once at the first check.
		const done = await newSystemImage({ writes: 2 });
		await checkUpdatesNow();
		expect(done).toEqual([]);
		expect(getOrchestratorState().packageCheck.consecutiveFailures).toBe(1);

		await checkUpdatesNow();
		expect(done).toEqual([PINS, "package check"]);
	});

	it("hold the install of a saved offer back as well", async () => {
		const done = await newSystemImage({ writes: 2 }, "available");
		expect(await installUpdatesNow({ scope: "packages" })).toEqual({
			started: false,
			reason: "not_available",
		});
		expect(done).toEqual([]);

		expect(await installUpdatesNow({ scope: "packages" })).toEqual({
			started: true,
		});
		expect(done).toEqual([PINS, "install"]);
	});

	// A device without an apt source of its own checks outside the orchestrator.
	it("hold the automatic check of such a device back as well", async () => {
		const done = await newSystemImage({ writes: 2 });
		// The startup test can leave a retry scheduled on this process clock.
		const [now, nanoseconds] = process.hrtime();
		const seconds = now + SKIP_RETRY_DELAY_MS / 1000;
		const clock = spyOn(process, "hrtime").mockReturnValue([
			seconds,
			nanoseconds,
		]);
		const timers = spyOn(globalThis, "setTimeout");
		setPeriodicUplinkGateForTest(async () => true);
		setSoftwareUpdateCheckRunner(() => {
			done.push("automatic check");
			return true;
		});
		try {
			periodicCheckForSoftwareUpdates();
			await Bun.sleep(20);
			expect(done).toEqual([]);
			expect(timers).toHaveBeenCalledWith(
				periodicCheckForSoftwareUpdates,
				SKIP_RETRY_DELAY_MS,
			);

			clock.mockReturnValue([
				seconds + SKIP_RETRY_DELAY_MS / 1000,
				nanoseconds,
			]);
			periodicCheckForSoftwareUpdates();
			await Bun.sleep(20);
			expect(done).toEqual([PINS, "automatic check"]);
		} finally {
			resetSoftwareUpdateCheckRunner();
			setPeriodicUplinkGateForTest(null);
			timers.mockRestore();
			clock.mockRestore();
		}
	});
});

it.each(["PACKAGE_CHECK_STARTED", "OS_CHECK_STARTED"] as const)(
	"%s does not leave a system image that failed to start",
	(type) => {
		const state = {
			...initialOrchestratorState(0),
			phase: "quarantined" as const,
			failureReason: "os_version_mismatch",
		};
		expect(reduceOrchestrator(state, { type, now: 1 })).toBe(state);
	},
);

it("a saved state that cannot be trusted is not left by a due check", async () => {
	const { device, fixture } = await failedInstall("install");
	resetOrchestratorRuntimeForTest();
	const damaged = JSON.stringify({
		...JSON.parse(readFileSync(fixture.file, "utf8")),
		osStageRecovery: { mode: "unknown" },
	});
	writeFileSync(fixture.file, damaged);

	await startUpdateOrchestrator(fixture.deps);
	device.now += 13 * HOUR;
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("quarantined");
	expect(getOrchestratorWireState().can_check_now).toBe(false);
	expect(device.imageChecks).toBe(0);
	expect(readFileSync(fixture.file, "utf8")).toBe(damaged);
	expect(await settleBeforePackagesAction()).toBe(false);
});
