import { describe, expect, test } from "bun:test";

import {
	deriveStartSuppressionContext,
	reportStartRetry,
	reportStartTerminalFailure,
} from "../modules/streaming/stream-start-retry-reporting.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import type { AppWebSocket } from "../rpc/types.ts";

describe("stream start suppression signal derivation", () => {
	test("a healthy live capability snapshot is not a restart window", () => {
		expect(
			deriveStartSuppressionContext({
				softwareUpdateActive: false,
				capabilities: {
					engineUnavailable: false,
				},
				uptimeMs: 120_000,
			}),
		).toEqual({
			softwareUpdateActive: false,
			engineRestartWindow: false,
			bootWindow: false,
			cancelledByStop: false,
		});
	});

	test("a cached unavailable snapshot is a known restart window", () => {
		expect(
			deriveStartSuppressionContext({
				softwareUpdateActive: false,
				capabilities: {
					engineUnavailable: true,
				},
				uptimeMs: 120_000,
			}),
		).toMatchObject({
			engineRestartWindow: true,
			bootWindow: false,
		});
	});

	test("an engine-starting snapshot keeps the boot window calm", () => {
		expect(
			deriveStartSuppressionContext({
				softwareUpdateActive: false,
				capabilities: {
					engineUnavailable: true,
					engineStarting: true,
				},
				uptimeMs: 120_000,
			}),
		).toMatchObject({
			engineRestartWindow: false,
			bootWindow: true,
		});
	});
});

test("a retry the caller explains itself raises no retry notice", () => {
	const messages: string[] = [];
	const ws = {
		send: (message: string) => messages.push(message),
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	addClient(ws);
	const retry = (notify?: boolean) =>
		reportStartRetry(
			{
				attemptId: "att_window",
				phase: "connect",
				class: "engine_unavailable",
				retry: {
					state: "scheduled",
					attempt: 1,
					nextAttempt: 2,
					maxAttempts: 5,
					delayMs: 1000,
					suppressed: false,
				},
			},
			notify === undefined ? {} : { notify },
		);
	const shown = () =>
		messages
			.flatMap((message) => JSON.parse(message).notification?.show ?? [])
			.filter((value) => value?.name === "stream_start_retry");
	try {
		retry(false);
		expect(shown()).toEqual([]);
		retry();
		expect(shown()).toHaveLength(1);
	} finally {
		removeClient(ws);
	}
});

test("a receiver that did not answer or refused is named, with what to check", () => {
	const messages: string[] = [];
	const ws = {
		send: (message: string) => messages.push(message),
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	addClient(ws);
	try {
		reportStartTerminalFailure({
			attemptId: "att_receiver",
			phase: "start-rpc",
			class: "receiver_unreachable",
			code: -32603,
			retry: {
				state: "not_retriable",
				attempt: 1,
				maxAttempts: 5,
				suppressed: false,
			},
		});
		const notification = messages
			.flatMap((message) => JSON.parse(message).notification?.show ?? [])
			.find((value) => value?.name === "stream_start_failed");
		expect(notification.key).toBe(
			"live.startFailure.class.receiver_unreachable",
		);
		expect(notification.msg).toContain("relay server or receiver");
		expect(notification.msg).toContain("address and Stream ID");
		expect(notification.msg).not.toContain("internal");
	} finally {
		removeClient(ws);
	}
});

test("an update refusal that waits for a restart asks for the restart", () => {
	const messages: string[] = [];
	const ws = {
		send: (message: string) => messages.push(message),
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	addClient(ws);
	try {
		reportStartTerminalFailure({
			attemptId: "att_restart",
			phase: "params",
			class: "update_in_progress",
			updateRestartRequired: true,
			retry: {
				state: "not_retriable",
				attempt: 1,
				maxAttempts: 5,
				suppressed: false,
			},
		});
		const notification = messages
			.flatMap((message) => JSON.parse(message).notification?.show ?? [])
			.find((value) => value?.name === "stream_start_failed");
		expect(notification.key).toBe(
			"notifications.streamStartUpdateRestartRequiredFailed",
		);
		expect(notification.msg).toContain("Restart the device");
		expect(notification.msg).not.toContain("finishes");
	} finally {
		removeClient(ws);
	}
});
