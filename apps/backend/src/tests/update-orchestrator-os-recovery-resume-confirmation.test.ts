/**
 * OS staging recovery across a restart and a manual recovery check: an
 * interrupted attempt is observed and never replayed, an unreadable probe
 * defers, and a failed record leaves `failed` only on positive OS evidence
 * (deb #5's persisted `failed / rauc_install_failed` is the legacy case).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../helpers/crypto.ts";
import {
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	recoverLegacyOsStage,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	getPersistentNotifications,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { serveLegacyOsRecovery } from "../rpc/legacy-os-recovery-socket.ts";
import { deps, dirs, tempDir } from "./helpers/os-recovery-resume-harness.ts";
import {
	ATTEMPT_ORIGIN,
	identifiedUnsafeRecord,
	PROOF,
	PROOF_WITH_ORIGIN,
	R6_SLOTS,
} from "./helpers/os-recovery-resume-inputs.ts";

afterEach(() => {
	resetOrchestratorRuntimeForTest();
	setOrchestratorStateFilePathForTest(null);
	for (const notice of getPersistentNotifications(true).show)
		if (notice.name.startsWith("update:")) notificationRemove(notice.name);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

describe("support recovery of an unsafe OS record without an origin file", () => {
	function legacyFixture(evidence = PROOF) {
		const calls = { stages: 0 };
		const agent = join(tempDir(), "agent.json");
		setOrchestratorStateFilePathForTest(agent);
		setOrchestratorRuntimeDepsForTest(deps(evidence, calls));
		setOrchestratorStateForTest({
			...initialOrchestratorState(0),
			phase: "failed",
			failureReason: "rauc_recovery_unproven",
			osStageRecovery: identifiedUnsafeRecord(),
		});
		saveOrchestratorState(getOrchestratorState());
		const bytes = readFileSync(agent, "utf8");
		return {
			agent,
			bytes,
			calls,
			request: { agentSha256: sha256Hex(bytes), origin: ATTEMPT_ORIGIN },
		};
	}

	test("keeps ordinary Check closed, then releases to manual retry on matching historical evidence", async () => {
		const { calls, request } = legacyFixture();
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "os_recovery_unproven",
		});
		expect(await recoverLegacyOsStage(request)).toBe("confirmed");
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			osStageRecovery: { mode: "operator", failedRounds: 1, nextRetryAt: null },
		});
		expect(await recoverLegacyOsStage(request)).toBe("not-applicable");
		await runOrchestratorTick();
		expect(calls.stages).toBe(0);
	});

	test("refuses if the agent bytes or historical attempt identity changed", async () => {
		const { agent, bytes, request } = legacyFixture();
		expect(
			await recoverLegacyOsStage({
				...request,
				origin: {
					...request.origin,
					attemptId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				},
			}),
		).toBe("origin-unknown");
		writeFileSync(agent, `${bytes}\n`);
		expect(await recoverLegacyOsStage(request)).toBe("superseded");
		expect(readFileSync(agent, "utf8")).toBe(`${bytes}\n`);
		expect(getOrchestratorState().phase).toBe("failed");
	});

	test.each([
		["install-live", { ...PROOF, quiescent: false }],
		["activation-armed", { ...PROOF, armed: true }],
		["staged-receipt", { ...PROOF, receipt: true }],
		[
			"other-slot-next-boot",
			{
				...PROOF,
				bootPrimary: "rootfs.1",
				slots: R6_SLOTS.map((slot) => ({
					...slot,
					primary: slot.name === "rootfs.1",
				})),
			},
		],
		["not-applicable", PROOF_WITH_ORIGIN],
		["not-applicable", { ...PROOF, origin: "unreadable" }],
	] as const)("keeps the record on %s", async (expected, evidence) => {
		const { agent, bytes, request } = legacyFixture(evidence);
		expect(await recoverLegacyOsStage(request)).toBe(expected);
		expect(readFileSync(agent, "utf8")).toBe(bytes);
		expect(getOrchestratorState().phase).toBe("failed");
	});

	test("refuses when the historical slots were reversed", async () => {
		const { agent, bytes, request } = legacyFixture();
		expect(
			await recoverLegacyOsStage({
				...request,
				origin: {
					...request.origin,
					bootedSlot: "rootfs.1",
					targetSlot: "rootfs.0",
				},
			}),
		).toBe("booted-slot-changed");
		expect(readFileSync(agent, "utf8")).toBe(bytes);
	});

	test("takes a strictly shaped POST on the local socket and preserves the record on bad input", async () => {
		const { agent, bytes, request } = legacyFixture();
		const unix = join(tempDir(), "s");
		const server = serveLegacyOsRecovery(unix);
		try {
			const url = "http://localhost/recover";
			expect((await fetch(url, { unix })).status).toBe(404);
			const body = JSON.stringify(request);
			const invalid = await fetch(url, {
				unix,
				method: "POST",
				body: `{"origin":null,${body.slice(1)}`,
			});
			expect(invalid.status).toBe(400);
			expect(readFileSync(agent, "utf8")).toBe(bytes);
			const accepted = await fetch(url, { unix, method: "POST", body });
			expect(accepted.status).toBe(200);
			expect(await accepted.json()).toEqual({ result: "confirmed" });
		} finally {
			await server.stop(true);
		}
	});
});

describe("a manual recovery check of an unsafe OS record", () => {
	test("clears it on positive proof and hands the next round to the operator", async () => {
		const calls = { stages: 0 };
		setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
		setOrchestratorRuntimeDepsForTest(deps(PROOF_WITH_ORIGIN, calls));
		setOrchestratorStateForTest({
			...initialOrchestratorState(0),
			phase: "failed",
			failureReason: "rauc_recovery_unproven",
			osStageRecovery: identifiedUnsafeRecord(),
		});
		saveOrchestratorState(getOrchestratorState());
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(getOrchestratorState().phase).toBe("os-available");
		expect(getOrchestratorState().osStageRecovery).toMatchObject({
			mode: "operator",
			failedRounds: 1,
		});
		await runOrchestratorTick();
		expect(calls.stages).toBe(0);
	});

	test("stays terminal without proof", async () => {
		setOrchestratorRuntimeDepsForTest(
			deps({ ...PROOF_WITH_ORIGIN, quiescent: false }, { stages: 0 }),
		);
		setOrchestratorStateForTest({
			...initialOrchestratorState(0),
			phase: "failed",
			failureReason: "rauc_recovery_unproven",
			osStageRecovery: identifiedUnsafeRecord(),
		});
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "busy",
		});
		expect(getOrchestratorState().phase).toBe("failed");
	});

	test("never clears X6, a package failure or a quarantine", async () => {
		for (const state of [
			{
				...initialOrchestratorState(0),
				phase: "failed" as const,
				failureReason: "commit_unit_absent_on_resume",
				osStageRecovery: {
					...identifiedUnsafeRecord(),
					mode: "automatic" as const,
				},
			},
			{
				...initialOrchestratorState(0),
				phase: "failed" as const,
				failureReason: "apt-exit-nonzero",
			},
			{
				...initialOrchestratorState(0),
				phase: "quarantined" as const,
				failureReason: "rauc_recovery_unproven",
				osStageRecovery: identifiedUnsafeRecord(),
			},
		]) {
			setOrchestratorRuntimeDepsForTest(deps(PROOF_WITH_ORIGIN, { stages: 0 }));
			setOrchestratorStateForTest(state);
			expect(await checkUpdatesNow()).toEqual({
				started: false,
				reason: "busy",
			});
			expect(getOrchestratorState()).toEqual(state);
			resetOrchestratorRuntimeForTest();
		}
	});
});
