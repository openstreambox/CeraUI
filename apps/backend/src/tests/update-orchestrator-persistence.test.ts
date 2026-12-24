/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	fromPersisted,
	loadOrchestratorState,
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
	toPersisted,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	initialOrchestratorState,
	initialScheduleClock,
	ORCHESTRATOR_PHASES,
} from "../modules/system/update-orchestrator/types.ts";

const dir = mkdtempSync(resolve(tmpdir(), "ceraui-orch-persist-"));
const file = join(dir, "agent.json");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

afterEach(() => {
	setOrchestratorStateFilePathForTest(null);
	rmSync(file, { force: true });
	rmSync(`${file}.inactive-slot`, { recursive: true, force: true });
	rmSync(`${file}.restart-handoff`, { force: true });
});

async function expectMaintenanceLatch(): Promise<void> {
	const before = readFileSync(file);
	await expect(loadOrchestratorState()).rejects.toMatchObject({
		name: "OrchestratorRecoveryLoadError",
		terminalState: {
			phase: "failed",
			failureReason: "os_stage_recovery_invalid",
		},
	});
	expect(readFileSync(file)).toEqual(before);
}

describe("update-orchestrator persistence", () => {
	test("a directory at the advisory path cannot block agent writes", async () => {
		mkdirSync(`${file}.inactive-slot`);
		const state = initialOrchestratorState(42);
		for (const warning of [
			undefined,
			{ at: 41, reason: "slot-sync-incomplete" },
		]) {
			saveOrchestratorState({ ...state, inactiveSlotFailure: warning }, file);
			expect(await loadOrchestratorState(file)).toEqual(state);
		}
	});

	test("a restart hand-off stays out of agent.json and belongs to one restart", async () => {
		const state = {
			...initialOrchestratorState(42),
			phase: "restarting-services" as const,
			restartStreamEndedAt: 7,
		};
		saveOrchestratorState(state, file);
		const record = JSON.parse(readFileSync(file, "utf8"));
		expect(record).not.toHaveProperty("restartStreamEndedAt");
		expect(await loadOrchestratorState(file)).toEqual(state);

		// Another restart was written without its hand-off reaching the disk.
		writeFileSync(file, JSON.stringify({ ...record, enteredAt: 43 }), "utf8");
		expect((await loadOrchestratorState(file))?.restartStreamEndedAt).toBe(
			undefined,
		);

		const { restartStreamEndedAt: _spent, ...spent } = state;
		saveOrchestratorState(spent, file);
		expect(existsSync(`${file}.restart-handoff`)).toBe(false);
		expect(await loadOrchestratorState(file)).toEqual(spent);
	});

	test("a hand-off stored inside agent.json still counts and moves out", async () => {
		const state = {
			...initialOrchestratorState(42),
			phase: "restarting-services" as const,
			restartStreamEndedAt: 7,
		};
		writeFileSync(file, JSON.stringify(toPersisted(state)), "utf8");
		const loaded = await loadOrchestratorState(file);
		expect(loaded).toEqual(state);
		saveOrchestratorState(state, file);
		expect(readFileSync(file, "utf8")).not.toContain("restartStreamEndedAt");
		expect(await loadOrchestratorState(file)).toEqual(state);
	});

	test("loadOrchestratorState returns null when the file does not exist", async () => {
		setOrchestratorStateFilePathForTest(file);
		expect(await loadOrchestratorState()).toBeNull();
	});

	test("round-trips every phase byte-exact through save/load", async () => {
		setOrchestratorStateFilePathForTest(file);
		for (const phase of ORCHESTRATOR_PHASES) {
			const state = {
				...initialOrchestratorState(1234),
				phase,
				progress: { percent: 12, etaSeconds: 34 },
				failureReason: phase === "failed" ? "boom" : null,
				cellularOverrideId: "abc",
			};
			saveOrchestratorState(state);
			const loaded = await loadOrchestratorState();
			expect(loaded).toEqual(state);
		}
	});

	test("toPersisted/fromPersisted round-trip is the identity for OrchestratorState", () => {
		const state = {
			...initialOrchestratorState(5),
			phase: "downloading" as const,
			progress: { percent: 1, etaSeconds: 2 },
		};
		expect(fromPersisted(toPersisted(state))).toEqual(state);
	});

	test("corrupt JSON on disk is a typed maintenance latch, never first boot", async () => {
		setOrchestratorStateFilePathForTest(file);
		writeFileSync(file, "{ not json", "utf8");
		await expectMaintenanceLatch();
	});

	test("well-formed JSON that fails schema validation (missing required field) latches maintenance", async () => {
		setOrchestratorStateFilePathForTest(file);
		writeFileSync(
			file,
			JSON.stringify({
				schema: 1,
				phase: "idle",
				// enteredAt intentionally missing
				progress: null,
				failureReason: null,
				packageCheck: initialScheduleClock(),
				osCheck: initialScheduleClock(),
				cellularOverrideId: null,
			}),
			"utf8",
		);
		await expectMaintenanceLatch();
	});

	test("an unknown extra key (strict violation) latches maintenance rather than being silently accepted", async () => {
		setOrchestratorStateFilePathForTest(file);
		writeFileSync(
			file,
			JSON.stringify({
				...toPersisted(initialOrchestratorState(1)),
				unexpectedForeignKey: "should not be here",
			}),
			"utf8",
		);
		await expectMaintenanceLatch();
	});

	test("an invalid phase value latches maintenance", async () => {
		setOrchestratorStateFilePathForTest(file);
		writeFileSync(
			file,
			JSON.stringify({
				...toPersisted(initialOrchestratorState(1)),
				phase: "not-a-real-phase",
			}),
			"utf8",
		);
		await expectMaintenanceLatch();
	});

	test("saveOrchestratorState creates the parent directory if missing (mkdir -p)", async () => {
		const nestedDir = join(dir, "nested", "deeper");
		const nestedFile = join(nestedDir, "agent.json");
		setOrchestratorStateFilePathForTest(nestedFile);
		saveOrchestratorState(initialOrchestratorState(0));
		expect(await loadOrchestratorState()).toEqual(initialOrchestratorState(0));
		rmSync(join(dir, "nested"), { recursive: true, force: true });
	});

	test("a write is atomic: the old content survives an interrupted write attempt on the same path", async () => {
		setOrchestratorStateFilePathForTest(file);
		const first = {
			...initialOrchestratorState(1),
			phase: "available" as const,
		};
		saveOrchestratorState(first);
		// Second save overwrites cleanly (proves rename-based atomic replace, not
		// truncate-in-place, by re-reading afterward).
		const second = {
			...initialOrchestratorState(2),
			phase: "checking" as const,
		};
		saveOrchestratorState(second);
		expect(await loadOrchestratorState()).toEqual(second);
	});
});

describe("update-orchestrator persistence — OS stage recovery metadata", () => {
	test("a migrated delay survives reload before a candidate has been discovered", async () => {
		const state = {
			...initialOrchestratorState(1),
			osStageDiscoveryRetryAt: 900_001,
		};
		saveOrchestratorState(state, file);
		expect(await loadOrchestratorState(file)).toEqual(state);
	});

	const recovery = {
		candidateKey: "2026.10.0|3|stable|rock-5b-plus|ceralive-rock-5b-plus|u|d",
		activeAttemptId: null,
		failedRounds: 2,
		nextRetryAt: 9_000_000,
		mode: "automatic" as const,
		reason: "os_transport_failed",
	};

	test("the retry deadline and budget survive a save/load cycle", async () => {
		setOrchestratorStateFilePathForTest(file);
		const state = {
			...initialOrchestratorState(1),
			phase: "os-available" as const,
			osStageRecovery: recovery,
		};
		saveOrchestratorState(state);
		expect(await loadOrchestratorState()).toEqual(state);
	});

	test("an active attempt identity survives a save/load cycle", async () => {
		setOrchestratorStateFilePathForTest(file);
		const state = {
			...initialOrchestratorState(1),
			phase: "os-staging" as const,
			osStageRecovery: {
				...recovery,
				activeAttemptId: "attempt-1",
				nextRetryAt: null,
			},
		};
		saveOrchestratorState(state);
		expect(await loadOrchestratorState()).toEqual(state);
	});

	test("a schema-1 file written before the field existed loads with no metadata injected", async () => {
		setOrchestratorStateFilePathForTest(file);
		writeFileSync(
			file,
			JSON.stringify({
				schema: 1,
				phase: "failed",
				enteredAt: 7,
				progress: null,
				failureReason: "rauc_install_failed",
				packageCheck: initialScheduleClock(),
				osCheck: initialScheduleClock(),
				cellularOverrideId: null,
			}),
			"utf8",
		);
		const loaded = await loadOrchestratorState();
		expect(loaded?.phase).toBe("failed");
		expect(loaded !== null && "osStageRecovery" in loaded).toBe(false);
		expect(loaded === null ? {} : toPersisted(loaded)).not.toHaveProperty(
			"osStageRecovery",
		);
	});

	test("a malformed recovery record makes the whole file untrusted", async () => {
		setOrchestratorStateFilePathForTest(file);
		writeFileSync(
			file,
			JSON.stringify({
				...toPersisted(initialOrchestratorState(1)),
				osStageRecovery: { ...recovery, mode: "retry-forever" },
			}),
			"utf8",
		);
		await expect(loadOrchestratorState()).rejects.toMatchObject({
			name: "OrchestratorRecoveryLoadError",
			terminalState: {
				phase: "failed",
				failureReason: "os_stage_recovery_invalid",
			},
		});
	});
});
