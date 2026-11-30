/**
 * The carrying startup hold after a backend restart refuses an update check
 * for about two minutes. Nothing is streaming or installing then, so the
 * refusal says the box just restarted (`restart_hold`) instead of the generic
 * "busy streaming or installing" (`check_unavailable`). Its own file: the
 * tracker's hold cannot be cleared once started. That keeps other suites clean
 * only under the repo runner's file isolation (`--parallel`); in one shared
 * process, carrying evidence another suite left behind also changes this one.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";

import { setup } from "../modules/setup.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { carryingTracker } from "../modules/system/carrying.ts";
import {
	initCarrying,
	tickCarrying,
} from "../modules/system/carrying-runtime.ts";
import * as imageApt from "../modules/system/image-apt-source.ts";
import * as recovery from "../modules/system/software-update-recovery.ts";
import {
	resetSoftwareUpdateCheckRunner,
	setSoftwareUpdateCheckRunner,
} from "../modules/system/software-updates.ts";
import { isHeldOnlyByCarryingStartup } from "../modules/system/stream-liveness-source.ts";
import {
	isStreamReconciliationCompleted,
	setStreamReconciliationCompletedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";
import * as notifications from "../modules/ui/notifications.ts";
import { checkForUpdatesProcedure } from "../rpc/procedures/system.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

const check = () =>
	call(checkForUpdatesProcedure, undefined, { context: makeContext() });

describe("an update check refused by the restart hold says so", () => {
	let dir = "";
	const savedMarker = process.env.CERALIVE_STREAMING_MARKER;
	const savedApt = setup.apt_update_enabled;
	let savedReconciled = true;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "restart-hold-"));
		process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
		setup.apt_update_enabled = true;
		savedReconciled = isStreamReconciliationCompleted();
		setStreamReconciliationCompletedForTest(true);
		updateStatus(false);
		updateStreamLifecycleState("idle");
		const now = performance.now();
		carryingTracker.start(now); // a backend restart within the boot
		carryingTracker.upload(now, { wlan0: 0 });
		// The runner refuses, as it does while the stream does not read idle.
		setSoftwareUpdateCheckRunner(() => false);
	});

	afterAll(() => {
		resetSoftwareUpdateCheckRunner();
		setup.apt_update_enabled = savedApt;
		setStreamReconciliationCompletedForTest(savedReconciled);
		if (savedMarker === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = savedMarker;
		rmSync(dir, { recursive: true, force: true });
	});

	test("only the hold: the refusal names the restart", async () => {
		expect(carryingTracker.startupChecking(performance.now())).toBe(true);
		expect(isHeldOnlyByCarryingStartup()).toBe(true);
		expect(await check()).toEqual({ success: false, error: "restart_hold" });
	});

	test("another gate that would refuse the check keeps the generic refusal", async () => {
		for (const closeGate of [
			() => [
				spyOn(imageApt, "imageAptSourceInUse").mockReturnValue(true),
				spyOn(imageApt, "imageClockUsable").mockReturnValue(false),
			],
			() => [
				spyOn(recovery, "isSoftwareUpdateRecoveryInconclusive").mockReturnValue(
					true,
				),
			],
		]) {
			const spies = closeGate();
			try {
				expect(isHeldOnlyByCarryingStartup()).toBe(true);
				expect(await check()).toEqual({
					success: false,
					error: "check_unavailable",
				});
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		}
		expect(await check()).toEqual({ success: false, error: "restart_hold" });
	});

	test("unreadable client counters during the hold are not the hold", async () => {
		const now = performance.now();
		carryingTracker.upload(now, null);
		try {
			expect(isHeldOnlyByCarryingStartup()).toBe(false);
			expect(await check()).toEqual({
				success: false,
				error: "check_unavailable",
			});
		} finally {
			carryingTracker.upload(performance.now(), { wlan0: 0 });
		}
		expect(isHeldOnlyByCarryingStartup()).toBe(true);
	});

	test("the notice says the box just restarted only while the hold is all there is", async () => {
		const broadcast = spyOn(notifications, "notificationSend");
		const lastKey = () =>
			broadcast.mock.calls
				.filter(([, name]) => name === "client-carrying")
				.at(-1)?.[8];
		try {
			initCarrying(false);
			await tickCarrying();
			expect(lastKey()).toBe("notifications.clientCarryingRestartHold");
			// The box's own stream is not confirmed: its own reason, not the hold.
			setStreamReconciliationCompletedForTest(false);
			await tickCarrying();
			expect(lastKey()).toBe("notifications.clientCarryingUnknown");
		} finally {
			setStreamReconciliationCompletedForTest(true);
			broadcast.mockRestore();
		}
	});

	test("a line the once-a-second limit held back is sent again on the next tick", async () => {
		let hold = false;
		const sent: unknown[] = [];
		const send = spyOn(notifications, "notificationSend").mockImplementation(
			(_conn, name, ...rest) => {
				if (name !== "client-carrying") return true;
				if (hold) {
					hold = false;
					return undefined;
				}
				sent.push(rest[6]);
				return true;
			},
		);
		try {
			initCarrying(false);
			await tickCarrying();
			expect(sent.at(-1)).toBe("notifications.clientCarryingRestartHold");
			const before = sent.length;
			// The copy changes within the limit, and is held back.
			hold = true;
			setStreamReconciliationCompletedForTest(false);
			await tickCarrying();
			expect(sent).toHaveLength(before);
			// Nothing else changes: the next tick still sends it, once.
			await tickCarrying();
			expect(sent.slice(before)).toEqual([
				"notifications.clientCarryingUnknown",
			]);
			await tickCarrying();
			expect(sent).toHaveLength(before + 1);
		} finally {
			setStreamReconciliationCompletedForTest(true);
			send.mockRestore();
		}
	});

	test("an unconfirmed stream of the box's own keeps the generic refusal", async () => {
		setStreamReconciliationCompletedForTest(false);
		try {
			expect(isHeldOnlyByCarryingStartup()).toBe(false);
			expect(await check()).toEqual({
				success: false,
				error: "check_unavailable",
			});
		} finally {
			setStreamReconciliationCompletedForTest(true);
		}
	});

	test("client traffic seen during the hold keeps the generic refusal", async () => {
		// Last: the evidence holds for two minutes.
		carryingTracker.session("rtmp-ingest", true, performance.now());
		try {
			expect(isHeldOnlyByCarryingStartup()).toBe(false);
			expect(await check()).toEqual({
				success: false,
				error: "check_unavailable",
			});
		} finally {
			carryingTracker.session("rtmp-ingest", false, performance.now());
		}
	});
});
