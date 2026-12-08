import { afterEach, beforeEach, expect, test } from "bun:test";
import { call } from "@orpc/server";
import { createInterlockBridge } from "../modules/modems/transition-engine.ts";
import {
	isStreamSessionUnconfirmed,
	publishStreamSessionUnconfirmed,
} from "../modules/streaming/stream-liveness.ts";
import { createSessionOwnership } from "../modules/streaming/stream-session-ownership.ts";
import { withDeviceType } from "../modules/system/device-detection.ts";
import {
	releaseStreamReconcileHold,
	setStreamReconcileHoldReleasedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";
import { setFccUnlockProcedure } from "../rpc/procedures/modems.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

// A backend that has started and has not yet heard from the engine.
beforeEach(() => {
	setStreamReconcileHoldReleasedForTest(false);
	publishStreamSessionUnconfirmed(false);
});

afterEach(() => {
	publishStreamSessionUnconfirmed(false);
	setStreamReconcileHoldReleasedForTest(true);
});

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

test("nothing has published the signal before the reconcile, and it reads unconfirmed until the hold is released", () => {
	expect(isStreamSessionUnconfirmed()).toBe(true);

	releaseStreamReconcileHold();
	expect(isStreamSessionUnconfirmed()).toBe(false);

	// After the release the signal is the session's own again.
	publishStreamSessionUnconfirmed(true);
	expect(isStreamSessionUnconfirmed()).toBe(true);
});

// The session as the composition root builds it, from the marker's answer.
function sessionAtBoot(marker: "present" | "absent") {
	const seeded: string[] = [];
	const published: boolean[] = [];
	createSessionOwnership({
		initialLiveness: () => (marker === "present" ? "unknown" : "idle"),
		createAttemptId: () => "boot",
		setStreamingStatus: () => undefined,
		stopRuntime: async () => undefined,
		queryRuntime: async () => "unknown",
		seedLifecycleState: (state) => seeded.push(state),
		setLivenessUnconfirmed: (unconfirmed) => {
			published.push(unconfirmed);
			publishStreamSessionUnconfirmed(unconfirmed);
		},
	});
	return { seeded, published };
}

test("with a session marker the session publishes unconfirmed itself, with or without the hold", () => {
	expect(sessionAtBoot("present")).toEqual({
		seeded: ["reconciling"],
		published: [true],
	});
	expect(isStreamSessionUnconfirmed()).toBe(true);

	releaseStreamReconcileHold();
	expect(isStreamSessionUnconfirmed()).toBe(true);
});

test("without a session marker the session publishes idle, and only the hold keeps the signal unconfirmed before the reconcile", async () => {
	expect(sessionAtBoot("absent")).toEqual({
		seeded: ["idle"],
		published: [false],
	});
	expect(isStreamSessionUnconfirmed()).toBe(true);
	expect(await createInterlockBridge("usb-1").canDisrupt()).toEqual({
		allow: false,
		reason: "the stream session is unconfirmed",
	});

	releaseStreamReconcileHold();
	expect(isStreamSessionUnconfirmed()).toBe(false);
});

test("a modem change asked for before the reconcile is refused like any unconfirmed session", async () => {
	await withDeviceType("real", async () => {
		expect(
			await call(
				setFccUnlockProcedure,
				{ device: "modem-1", enabled: true, confirm: true },
				{ context: makeContext() },
			),
		).toEqual({ success: false, refusal: "streaming_active" });
	});
});
