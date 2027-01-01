/*
 * A phone-only box never leaves restart as a dead end. While a connected device
 * sends through it, or it cannot tell after the startup check, a local operator
 * can restart after a confirmation that names what stops. The acceptance waives
 * client traffic alone: never the box's own stream, the startup check, an
 * update, another power action, or a relayed or remote session.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rebootInputSchema } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";

import { logger } from "../helpers/logger.ts";
import { setup } from "../modules/setup.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { carryingTracker } from "../modules/system/carrying.ts";
import type { StreamLiveness } from "../modules/system/disruptive-action-gate.ts";
import {
	admitRemoteDisruptiveAction,
	getDisruptiveActionDecision,
} from "../modules/system/disruptive-action-runtime.ts";
import * as softwareUpdates from "../modules/system/software-updates.ts";
import { setStreamReconciliationCompletedForTest } from "../modules/system/stream-reconciliation-latch.ts";
import { resetOrchestratorRuntimeForTest } from "../modules/system/update-orchestrator/runtime.ts";
import {
	rebootProcedure,
	resetPowerCommandRunner,
	setPowerCommandRunner,
} from "../rpc/procedures/system.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

const STREAMING = { allowed: false, reason: "streaming" } as const;
const UNKNOWN = {
	allowed: false,
	reason: "stream_liveness_unknown",
} as const;

function makeContext(opts: {
	senderId?: string;
	remoteAddress?: string;
}): RPCContext {
	const ws = {
		send: () => {},
		remoteAddress: opts.remoteAddress ?? "127.0.0.1",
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
		getSenderId: () => opts.senderId,
		clearSenderId: () => {},
	};
}

const confirmedRestart = () =>
	getDisruptiveActionDecision({
		powerAction: "reboot",
		acceptCarryingCost: true,
	});

const saved = {
	engine: setup.engine,
	NODE_ENV: process.env.NODE_ENV,
	MOCK_MODE: process.env.MOCK_MODE,
};
// Only the tracker's answer is replaced: recording real traffic would keep its
// two-minute hold for the tests after this file. The box's own evidence is real.
let client: StreamLiveness;
let startupCheck: boolean;
const spies: { mockRestore(): void }[] = [];

beforeEach(() => {
	setup.engine = "none";
	client = "streaming";
	startupCheck = false;
	spies.push(
		spyOn(carryingTracker, "read").mockImplementation(() => client),
		spyOn(carryingTracker, "startupChecking").mockImplementation(
			() => startupCheck,
		),
	);
	resetOrchestratorRuntimeForTest();
	setStreamReconciliationCompletedForTest(true);
	updateStatus(false);
	updateStreamLifecycleState("idle");
});

afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
	setup.engine = saved.engine;
	for (const key of ["NODE_ENV", "MOCK_MODE"] as const) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	resetPowerCommandRunner();
	setStreamReconciliationCompletedForTest(true);
	updateStatus(false);
	updateStreamLifecycleState("idle");
	resetOrchestratorRuntimeForTest();
});

describe("restart while a phone-only box carries client traffic", () => {
	test("a plain restart stays held", () => {
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual(
			STREAMING,
		);
		client = "unknown";
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual(
			UNKNOWN,
		);
	});

	test("a confirmed restart is admitted while carrying", () => {
		expect(confirmedRestart()).toEqual({ allowed: true });
	});

	test("a confirmed restart is admitted when traffic is unknown after the startup check", () => {
		client = "unknown";
		expect(confirmedRestart()).toEqual({ allowed: true });
	});

	test("the startup check still holds a confirmed restart", () => {
		client = "unknown";
		startupCheck = true;
		expect(confirmedRestart()).toEqual(UNKNOWN);
	});

	test("the box's own live stream is never overridden", () => {
		updateStatus(true);
		expect(confirmedRestart()).toEqual(STREAMING);
	});

	test("the box's own unconfirmed stream is never overridden", () => {
		updateStreamLifecycleState("starting");
		expect(confirmedRestart()).toEqual(UNKNOWN);
	});

	test("an own session that is still being reconciled is never overridden", () => {
		setStreamReconciliationCompletedForTest(false);
		expect(confirmedRestart()).toEqual(UNKNOWN);
	});

	test("a box with an encoder ignores the acceptance", () => {
		setup.engine = "cerastream";
		expect(confirmedRestart()).toEqual(STREAMING);
	});

	test("an update still holds a confirmed restart", () => {
		spies.push(spyOn(softwareUpdates, "isUpdating").mockReturnValue(true));
		expect(confirmedRestart()).toEqual({
			allowed: false,
			reason: "update_in_progress",
		});
	});

	test.each(["poweroff", "factory-reset"] as const)(
		"the acceptance never admits %s",
		(powerAction) => {
			expect(
				getDisruptiveActionDecision({ powerAction, acceptCarryingCost: true }),
			).toEqual(STREAMING);
		},
	);

	test("a confirmed remote command keeps the plain hold", () => {
		expect(admitRemoteDisruptiveAction("system.reboot")).toEqual({
			ok: false,
			refusal: "streaming",
		});
	});
});

describe("reboot procedure", () => {
	let commands: string[];
	beforeEach(() => {
		process.env.NODE_ENV = "production";
		delete process.env.MOCK_MODE;
		commands = [];
		setPowerCommandRunner((command) => {
			commands.push(command);
			return undefined;
		});
	});

	test("a local operator's confirmed restart reaches the runner once and is logged", async () => {
		const info = spyOn(logger, "info");
		spies.push(info);
		const result = await call(
			rebootProcedure,
			{ acceptCarryingCost: true },
			{ context: makeContext({}) },
		);
		expect(result).toEqual({ success: true });
		expect(commands).toEqual(["reboot"]);
		expect(info.mock.calls.map(([message]) => String(message))).toContain(
			"System: restart confirmed although a device may be sending through the box",
		);
	});

	test("without the acceptance client traffic holds the restart", async () => {
		const result = await call(rebootProcedure, undefined, {
			context: makeContext({}),
		});
		expect(result).toEqual({ success: false, error: "streaming" });
		expect(commands).toEqual([]);
	});

	test.each([
		["a relayed session", { senderId: "remote-viewer" }],
		["the remote control channel", { remoteAddress: "control-channel" }],
	])("%s cannot accept the cost", async (_label, opts) => {
		const result = await call(
			rebootProcedure,
			{ acceptCarryingCost: true },
			{ context: makeContext(opts) },
		);
		expect(result).toEqual({ success: false, error: "streaming" });
		expect(commands).toEqual([]);
	});
});

describe("reboot input", () => {
	test("accepts nothing, an empty object or an explicit true", () => {
		for (const input of [undefined, {}, { acceptCarryingCost: true }])
			expect(rebootInputSchema.safeParse(input).success).toBe(true);
	});

	test("rejects false, strings and unknown keys", () => {
		for (const input of [
			{ acceptCarryingCost: false },
			{ acceptCarryingCost: "yes" },
			{ force: true },
		])
			expect(rebootInputSchema.safeParse(input).success).toBe(false);
	});
});
