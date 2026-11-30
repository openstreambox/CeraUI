import { describe, expect, test } from "bun:test";

import {
	deriveStartSuppressionContext,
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

test("a receiver that did not answer is named, not called an engine error", () => {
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
		expect(notification.msg).not.toContain("internal");
	} finally {
		removeClient(ws);
	}
});
