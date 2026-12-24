/**
 * OS staging recovery across a restart and a manual recovery check: an
 * interrupted attempt is observed and never replayed, an unreadable probe
 * defers, and a failed record leaves `failed` only on positive OS evidence
 * (deb #5's persisted `failed / rauc_install_failed` is the legacy case).
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync, rmSync, type Stats, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../helpers/crypto.ts";
import { logger } from "../helpers/logger.ts";
import * as streamLivenessSource from "../modules/system/stream-liveness-source.ts";
import {
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	getOrchestratorWireState,
	type OrchestratorRuntimeDeps,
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
import {
	serveLegacyOsRecovery,
	startLegacyOsRecoverySocket,
} from "../rpc/legacy-os-recovery-socket.ts";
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
	function legacyFixture(
		evidence = PROOF,
		record = identifiedUnsafeRecord(),
		overrides: Partial<OrchestratorRuntimeDeps> = {},
	) {
		const calls = { stages: 0 };
		const agent = join(tempDir(), "agent.json");
		setOrchestratorStateFilePathForTest(agent);
		setOrchestratorRuntimeDepsForTest(deps(evidence, calls, overrides));
		setOrchestratorStateForTest({
			...initialOrchestratorState(0),
			phase: "failed",
			failureReason: "rauc_recovery_unproven",
			osStageRecovery: record,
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

	test("logs unknown for an opaque legacy key on refusal and confirmation", async () => {
		const candidateKey = "opaque-legacy-candidate";
		const { request } = legacyFixture(PROOF, {
			...identifiedUnsafeRecord(),
			candidateKey,
		});
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		const info = spyOn(logger, "info").mockImplementation(() => logger);
		try {
			expect(await checkUpdatesNow()).toEqual({
				started: false,
				reason: "os_recovery_unproven",
			});
			expect(getOrchestratorState().phase).toBe("failed");
			expect(await recoverLegacyOsStage(request)).toBe("confirmed");
			expect(getOrchestratorState().osStageRecovery?.mode).toBe("operator");

			const [blocked, confirmed] = [
				warn.mock.calls.find(
					([, fields]) => fields?.event === "os-unsafe-record-blocked",
				)?.[1],
				info.mock.calls.find(
					([, fields]) => fields?.event === "os-unsafe-record-confirmed",
				)?.[1],
			];
			expect(blocked).toMatchObject({
				blocker: "origin-unknown",
				version: "unknown",
			});
			expect(confirmed).toMatchObject({
				source: "local-support",
				version: "unknown",
			});
			expect(JSON.stringify([blocked, confirmed])).not.toContain(candidateKey);
		} finally {
			warn.mockRestore();
			info.mockRestore();
		}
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

	test("answers the stream startup hold apart from a live stream and keeps the record", async () => {
		const { agent, bytes, request } = legacyFixture(
			PROOF,
			identifiedUnsafeRecord(),
			{ isStreamLive: () => true },
		);
		const hold = spyOn(
			streamLivenessSource,
			"isHeldOnlyByCarryingStartup",
		).mockReturnValue(true);
		try {
			expect(await recoverLegacyOsStage(request)).toBe("stream-startup-hold");
			expect(readFileSync(agent, "utf8")).toBe(bytes);
			expect(getOrchestratorState().phase).toBe("failed");
		} finally {
			hold.mockRestore();
		}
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
			const oversized = await fetch(url, {
				unix,
				method: "POST",
				body: "x".repeat(1025),
			});
			expect(oversized.status).toBe(413);
			expect(readFileSync(agent, "utf8")).toBe(bytes);
			const accepted = await fetch(url, { unix, method: "POST", body });
			expect(accepted.status).toBe(200);
			expect(await accepted.json()).toEqual({ result: "confirmed" });
		} finally {
			await server.stop(true);
		}
	});

	test("answers 409 and keeps the record when a prior boot left a history gap", async () => {
		const origin = {
			...ATTEMPT_ORIGIN,
			bootId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		};
		const { agent, bytes, request } = legacyFixture(
			PROOF,
			identifiedUnsafeRecord(),
			{
				readRecordedBoots: () => [
					{ bootId: origin.bootId, bootname: "A" },
					{
						bootId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
						bootname: null,
					},
				],
			},
		);
		const unix = join(tempDir(), "s");
		const server = serveLegacyOsRecovery(unix);
		try {
			const response = await fetch("http://localhost/recover", {
				unix,
				method: "POST",
				body: JSON.stringify({ ...request, origin }),
			});
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ result: "origin-unknown" });
			expect(readFileSync(agent, "utf8")).toBe(bytes);
		} finally {
			await server.stop(true);
		}
	});
});

describe("legacy OS recovery listener startup", () => {
	const directory = "/run/ceralive";
	const socket = `${directory}/legacy-os-recovery.sock`;
	const stats = (overrides: Partial<Stats> = {}) =>
		({ uid: 0, mode: 0o700, isDirectory: () => true, ...overrides }) as Stats;

	function startup(dir = stats(), existing?: Stats, uid = 0) {
		const stop = mock(() => Promise.resolve());
		const server = { stop } as ReturnType<typeof serveLegacyOsRecovery>;
		const deps = {
			lstat: mock((path: string) => (path === directory ? dir : existing)),
			chmod: mock((_path: string, _mode: number) => undefined),
			getuid: mock(() => uid),
			serve: mock(() => server),
		};
		return { deps, server, stop };
	}

	function start({ deps }: ReturnType<typeof startup>) {
		// Keep any fallback to the system UID off the host runtime directory.
		const hostUid = spyOn(process, "getuid").mockReturnValue(1000);
		try {
			return startLegacyOsRecoverySocket(deps);
		} finally {
			hostUid.mockRestore();
		}
	}

	test("checks the UID before reading the runtime directory", () => {
		const fixture = startup(stats(), undefined, 1000);
		expect(start(fixture)).toBeNull();
		expect(fixture.deps.getuid).toHaveBeenCalledTimes(1);
		expect(fixture.deps.lstat).not.toHaveBeenCalled();
	});

	test.each([
		["non-root owner", stats({ uid: 1000 })],
		["public mode", stats({ mode: 0o755 })],
		[
			"symlink",
			stats({ isDirectory: () => false, isSymbolicLink: () => true }),
		],
	] as const)("refuses a runtime directory with %s", (_condition, dir) => {
		const fixture = startup(dir);
		expect(() => start(fixture)).toThrow("Unsafe local recovery directory");
		expect(fixture.deps.serve).not.toHaveBeenCalled();
	});

	test("refuses an occupied socket path", () => {
		const fixture = startup(stats(), stats({ isDirectory: () => false }));
		expect(() => start(fixture)).toThrow(
			"Local recovery socket is already present",
		);
		expect(fixture.deps.serve).not.toHaveBeenCalled();
	});

	test("opens one socket with mode 0600", () => {
		const fixture = startup();
		expect(start(fixture)).toBe(fixture.server);
		expect(fixture.deps.serve).toHaveBeenCalledWith(socket);
		expect(fixture.deps.chmod).toHaveBeenCalledWith(socket, 0o600);
	});

	test("stops the listener when chmod fails", () => {
		const fixture = startup();
		const refusal = new Error("chmod refused");
		fixture.deps.chmod.mockImplementation(() => {
			throw refusal;
		});
		expect(() => start(fixture)).toThrow(refusal);
		expect(fixture.stop).toHaveBeenCalledWith(true);
	});
});

describe("a manual recovery check of an unsafe OS record", () => {
	test.each([
		"rauc_recovery_unproven",
		"os_stage_outcome_unknown_after_restart",
		"rauc_install_failed",
	])(
		"the published manual check reaches positive proof for %s",
		async (reason) => {
			setOrchestratorStateFilePathForTest(join(tempDir(), "agent.json"));
			const legacy = reason === "rauc_install_failed";
			setOrchestratorRuntimeDepsForTest(
				deps(legacy ? PROOF : PROOF_WITH_ORIGIN, { stages: 0 }),
			);
			setOrchestratorStateForTest({
				...initialOrchestratorState(0),
				phase: "failed",
				failureReason: reason,
				...(!legacy && {
					osStageRecovery: { ...identifiedUnsafeRecord(), reason },
				}),
			});
			saveOrchestratorState(getOrchestratorState());
			const wire = getOrchestratorWireState();
			const result = await checkUpdatesNow();
			expect(result.started).toBe(true);
			expect(wire.can_check_now).toBe(result.started);
		},
	);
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
		expect(getOrchestratorWireState().can_check_now).toBe(false);
		expect(getOrchestratorState().phase).toBe("failed");
	});

	test("never clears X6, an unknown failure or a failed system image", async () => {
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
				failureReason: "os_version_mismatch",
				osStageRecovery: identifiedUnsafeRecord(),
			},
		]) {
			setOrchestratorRuntimeDepsForTest(deps(PROOF_WITH_ORIGIN, { stages: 0 }));
			setOrchestratorStateForTest(state);
			expect(getOrchestratorWireState().can_check_now).toBe(false);
			expect(await checkUpdatesNow()).toEqual({
				started: false,
				reason: "busy",
			});
			expect(getOrchestratorState()).toEqual(state);
			resetOrchestratorRuntimeForTest();
		}
	});
});
