/** The notice of a cut image install follows the switch for automatic system installs. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateSettingsSchema } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import { setUpdateCapabilityPathForTest } from "../modules/system/update-capabilities.ts";
import { OsStageError } from "../modules/system/update-orchestrator/os-stage-error.ts";
import {
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	loadUpdateSettings,
	setUpdateSettingsFilePathForTest,
} from "../modules/system/update-settings.ts";
import {
	getPersistentNotifications,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { setUpdateSettingsProcedure } from "../rpc/procedures/system.procedure.ts";
import { quarantineDirs } from "./helpers/orchestrator-runtime-harness.ts";
import {
	harness,
	noticeId,
	osNotices,
} from "./helpers/orchestrator-runtime-os-scheduler.ts";
import { wifiProtocolContext } from "./helpers/wifi-protocol-context.ts";

const dir = mkdtempSync(join(tmpdir(), "ceraui-os-stage-notice-switch-"));
const file = join(dir, "update-settings.json");
const retry = `update:os-stage-retry:${noticeId}`;
const operator = `update:os-stage-operator:${noticeId}`;
const unresolved = `update:os-stage-unresolved:${noticeId}`;

function switchAutomaticInstalls(systemAuto: boolean) {
	return call(
		setUpdateSettingsProcedure,
		updateSettingsSchema.parse({ systemAuto }),
		{ context: wifiProtocolContext() },
	);
}

async function failedInstall(
	reason: ConstructorParameters<typeof OsStageError>[0],
	duringDownload: () => Promise<unknown> = async () => undefined,
) {
	let attempts = 0;
	harness([], {
		loadSettings: () => loadUpdateSettings(),
		stageOs: async () => {
			attempts++;
			await duringDownload();
			throw new OsStageError(reason);
		},
	});
	await installUpdatesNow();
	expect(attempts).toBe(1);
}

beforeEach(() => {
	setUpdateSettingsFilePathForTest(file);
	setUpdateCapabilityPathForTest(join(dir, "no-capabilities.json"));
});
afterEach(() => {
	resetOrchestratorRuntimeForTest();
	for (const notice of getPersistentNotifications(true).show)
		if (notice.name.startsWith("update:")) notificationRemove(notice.name);
	for (const path of quarantineDirs.splice(0))
		rmSync(path, { recursive: true });
	setUpdateSettingsFilePathForTest(null);
	setUpdateCapabilityPathForTest(null);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.each([
	["off", false, operator],
	["on", true, retry],
] as const)(
	"switched %s during the download, the notice of its failure already says so",
	async (_switched, systemAuto, notice) => {
		await switchAutomaticInstalls(!systemAuto);
		await failedInstall("os_transport_failed", () =>
			switchAutomaticInstalls(systemAuto),
		);
		expect(osNotices()).toEqual([notice]);
	},
);

test("a switch corrects an open notice at once, in both directions", async () => {
	await switchAutomaticInstalls(true);
	await failedInstall("os_transport_failed");
	expect(osNotices()).toEqual([retry]);
	await switchAutomaticInstalls(false);
	expect(osNotices()).toEqual([operator]);
	await switchAutomaticInstalls(true);
	expect(osNotices()).toEqual([retry]);
});

test("a switch does not bring back a notice somebody closed", async () => {
	await switchAutomaticInstalls(true);
	await failedInstall("os_transport_failed");
	notificationRemove(retry);
	await switchAutomaticInstalls(false);
	expect(osNotices()).toEqual([]);
});

test.each([
	["rauc_install_failed", operator],
	["rauc_recovery_unproven", unresolved],
] as const)(
	"the notice of %s promises no retry and stays as it is",
	async (reason, name) => {
		await failedInstall(reason);
		const shown = () =>
			getPersistentNotifications(true).show.filter((n) => n.name === name);
		const before = shown();
		expect(before).toHaveLength(1);
		await switchAutomaticInstalls(false);
		await switchAutomaticInstalls(true);
		expect(osNotices()).toEqual([name]);
		expect(shown()).toEqual(before);
	},
);
