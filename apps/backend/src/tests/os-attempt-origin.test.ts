import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../helpers/logger.ts";
import {
	OS_ATTEMPT_ORIGIN_NAME,
	type OsAttemptOrigin,
	readOsAttemptOrigin,
	writeOsAttemptOrigin,
} from "../modules/system/update-orchestrator/os-attempt-origin.ts";
import { runOsStageJob } from "../modules/system/update-orchestrator/os-stage-run.ts";
import { setOrchestratorStateFilePathForTest } from "../modules/system/update-orchestrator/persistence.ts";
import { cleanupRecovery } from "./helpers/os-recovery-harness.ts";
import { harness } from "./helpers/os-stage-run-harness.ts";
import { manifest } from "./helpers/os-stage-run-inputs.ts";

const dirs: string[] = [];
afterEach(() => {
	cleanupRecovery();
	setOrchestratorStateFilePathForTest(null);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function stateDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "os-attempt-origin-"));
	dirs.push(dir);
	setOrchestratorStateFilePathForTest(join(dir, "agent.json"));
	return dir;
}

const ORIGIN: OsAttemptOrigin = {
	schema: 1,
	attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	bootId: "boot-B",
	bootedSlot: "rootfs.1",
	targetSlot: "rootfs.0",
};

test("the origin is read back next to the orchestrator state", () => {
	stateDir();
	expect(readOsAttemptOrigin()).toBeNull();
	writeOsAttemptOrigin(ORIGIN);
	expect(readOsAttemptOrigin()).toEqual(ORIGIN);
	writeOsAttemptOrigin({ ...ORIGIN, bootId: "boot-C" });
	expect(readOsAttemptOrigin()).toEqual({ ...ORIGIN, bootId: "boot-C" });
});

test("a damaged or foreign origin file reads as unreadable, never as an origin", () => {
	const dir = stateDir();
	const path = join(dir, OS_ATTEMPT_ORIGIN_NAME);
	for (const text of [
		"{",
		JSON.stringify({ ...ORIGIN, schema: 2 }),
		JSON.stringify({ ...ORIGIN, attemptId: "not-a-uuid" }),
		JSON.stringify({ ...ORIGIN, bootedSlot: "" }),
		JSON.stringify({ ...ORIGIN, extra: true }),
	]) {
		writeFileSync(path, text);
		expect(readOsAttemptOrigin()).toBe("unreadable");
	}
});

test("the stage run records the origin before each attempt may touch the target", async () => {
	const h = await harness();
	const origins: OsAttemptOrigin[] = [];
	expect(
		await runOsStageJob(manifest, h.control, {
			...h.deps,
			recordOrigin: (origin) => {
				h.events.push("origin");
				origins.push(origin);
			},
		}),
	).toBe("receipt");
	const order = h.events.filter(
		(event) =>
			event === "origin" ||
			event.startsWith("begin:") ||
			event.startsWith("install:"),
	);
	expect(order).toEqual([
		"origin",
		"begin:wlan0/4",
		"install:1",
		"origin",
		"begin:eth0/4",
		"install:2",
	]);
	expect(origins[0]).toEqual({
		schema: 1,
		attemptId: h.control.attemptId,
		bootId: "boot-B",
		bootedSlot: "rootfs.1",
		targetSlot: "rootfs.0",
	});
});

test("an origin that cannot be written is logged and does not stop the attempt", async () => {
	const h = await harness();
	const warn = spyOn(logger, "warn");
	try {
		expect(
			await runOsStageJob(manifest, h.control, {
				...h.deps,
				recordOrigin: () => {
					throw new Error("EROFS");
				},
			}),
		).toBe("receipt");
		expect(
			warn.mock.calls.some(
				([, fields]) =>
					(fields as { event?: string } | undefined)?.event ===
					"os-attempt-origin-unwritten",
			),
		).toBe(true);
	} finally {
		warn.mockRestore();
	}
});
