/// <reference types="bun" />
// A package install that failed must not end the search for updates: the failure
// stays in view until the next check, and that check leaves it.
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { UpdateState } from "@ceraui/rpc/schemas";
import { reduceOrchestrator } from "../modules/system/update-orchestrator/reducer.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	getOrchestratorWireState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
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
	await startUpdateOrchestrator(fixture.deps);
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
});
