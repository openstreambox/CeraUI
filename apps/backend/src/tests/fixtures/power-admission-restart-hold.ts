import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup } from "../../modules/setup.ts";
import { updateStreamLifecycleState } from "../../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../../modules/streaming/streaming.ts";
import { carryingTracker } from "../../modules/system/carrying.ts";
import { getDisruptiveActionDecision } from "../../modules/system/disruptive-action-runtime.ts";
import { setStreamReconciliationCompletedForTest } from "../../modules/system/stream-reconciliation-latch.ts";
import { resetOrchestratorRuntimeForTest } from "../../modules/system/update-orchestrator/runtime.ts";

describe("the phone-only power-off exception waives only the restart hold", () => {
	const savedEngine = setup.engine;
	let dir = "";
	const savedMarker = process.env.CERALIVE_STREAMING_MARKER;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "phone-exception-"));
		process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
		setup.engine = "none";
		setStreamReconciliationCompletedForTest(true);
		resetOrchestratorRuntimeForTest();
		updateStatus(false);
		updateStreamLifecycleState("idle");
		const now = performance.now();
		carryingTracker.start(now); // a backend restart within the boot
		carryingTracker.upload(now, { wlan0: 0 });
	});
	afterEach(() => {
		setup.engine = savedEngine;
		setStreamReconciliationCompletedForTest(true);
		if (savedMarker === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = savedMarker;
		rmSync(dir, { recursive: true, force: true });
	});

	test("only the restart hold: power-off is admitted", () => {
		expect(carryingTracker.startupChecking(performance.now())).toBe(true);
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: true,
		});
	});

	test("reboot and other engines are not covered", () => {
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: false,
			reason: "stream_liveness_unknown",
		});
		setup.engine = "ceracoder";
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: false,
			reason: "stream_liveness_unknown",
		});
	});

	test("encoder uncertainty is not waived", () => {
		setStreamReconciliationCompletedForTest(false);
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: false,
			reason: "stream_liveness_unknown",
		});
	});

	test("an unexplained streaming marker is not waived", () => {
		writeFileSync(process.env.CERALIVE_STREAMING_MARKER ?? "", "");
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: false,
			reason: "stream_liveness_unknown",
		});
	});

	test("client traffic that is still qualifying is not waived", () => {
		const now = performance.now();
		carryingTracker.upload(now + 1_000, { wlan0: 500_000 }); // 4 Mbit/s
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: false,
			reason: "stream_liveness_unknown",
		});
	});
});
