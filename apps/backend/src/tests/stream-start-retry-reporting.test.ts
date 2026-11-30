import { describe, expect, test } from "bun:test";

import {
	deriveStartSuppressionContext,
	reportStartRetry,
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
