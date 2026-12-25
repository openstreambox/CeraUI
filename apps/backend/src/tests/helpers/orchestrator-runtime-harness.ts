/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * The effects/runtime layer (Todo 36) — the three operator RPC actions and the
 * invariant the plan calls out explicitly: `installUpdatesNow` bypasses IDLE
 * but NEVER bypasses the D8 stream-admission block.
 */

import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { UpdateState } from "@ceraui/rpc/schemas";
import { UpdateQuarantine } from "../../modules/system/update-orchestrator/quarantine.ts";
import {
	defaultOrchestratorRuntimeDeps,
	type OrchestratorRuntimeDeps,
} from "../../modules/system/update-orchestrator/runtime.ts";
import { withMemoryPersistence } from "./orchestrator-memory-persistence.ts";
import { acquireTestOsStageControl } from "./os-stage-test-control.ts";

export const quarantineDirs: string[] = [];

export function testQuarantine(
	writePins?: (text: string) => Promise<void>,
): UpdateQuarantine {
	let dir: string | undefined;
	onTestFinished(() => {
		if (dir === undefined) return;
		// Some callers already clean their fixtures in afterEach.
		const index = quarantineDirs.indexOf(dir);
		if (index !== -1) quarantineDirs.splice(index, 1);
		rmSync(dir, { recursive: true, force: true });
	});
	dir = mkdtempSync(resolve(tmpdir(), "ceraui-orchestrator-runtime-"));
	quarantineDirs.push(dir);
	return new UpdateQuarantine(join(dir, "quarantine.json"), writePins);
}

/** The data disk is full: no record can be written until `full` is false. */
export function fullDataDisk(quarantine: UpdateQuarantine): { full: boolean } {
	const store = quarantine as unknown as {
		persist(doc: unknown): Promise<void>;
	};
	const write = store.persist.bind(quarantine);
	const disk = { full: true };
	store.persist = async (doc) => {
		if (disk.full) throw new Error("ENOSPC: no space left on device, write");
		await write(doc);
	};
	return disk;
}

export function fakeDeps(
	overrides: Partial<OrchestratorRuntimeDeps> = {},
): OrchestratorRuntimeDeps {
	const defaults = { ...defaultOrchestratorRuntimeDeps };
	delete defaults.readPackageRecoveryEvidence;
	return withMemoryPersistence({
		...defaults,
		acquireOsStageControl: acquireTestOsStageControl,
		acquireUpdateRecoveryLock: acquireTestOsStageControl,
		acquirePackageRecoveryLocks: acquireTestOsStageControl,
		now: () => 1_000_000,
		observeCredentials: () => Promise.resolve(),
		random: () => 0.5,
		loadSettings: async () => ({
			packagesAuto: true,
			systemAuto: true,
			schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
			channel: "stable",
			allowPackagesOverCellular: true,
			allowSystemOverCellular: false,
		}),
		loadCapabilities: async () => ({ mode: "legacy", features: [] }),
		isIdle: async () => true,
		isStreamLive: () => false,
		onlyMeteredCandidateExists: async () => false,
		runPackageCheck: async () => null,
		startPackageInstall: () => ({ started: true }),
		// The fake launch has no systemd unit to keep a name.
		installUnitFree: async () => true,
		getPackageInstallWireState: () => ({ kind: "idle" }) as UpdateState,
		isCommitStageRunning: async () => false,
		checkOsManifest: async () => ({
			available: false,
			rateLimited: false,
			failed: false,
			reason: "",
		}),
		startSlotSync: async () => {
			// Package fixtures must not dispatch the host mirror service.
		},
		inspectSlotSync: async () => ({ kind: "absent" }),
		resetSlotSyncFailure: async () => {
			// The absent fixture unit has no host failure record to reset.
		},
		recoverSoftwareUpdateIfRunning: async () => false,
		readPackageAttempt: async () => undefined,
		persist: () => {
			// withMemoryPersistence owns authoritative fixture storage.
		},
		...overrides,
	});
}
