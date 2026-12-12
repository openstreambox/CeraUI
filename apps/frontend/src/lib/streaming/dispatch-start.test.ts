/**
 * A Start the device takes while nothing publishes to the network input: the
 * reply is not a failure and not a running stream, so the optimistic "starting"
 * must settle without a stop reason. The reconnect status says the rest.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reply = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock("$lib/helpers/SystemHelper", () => ({
	startStreaming: vi.fn((readmit: () => unknown) => {
		readmit();
		return Promise.resolve(reply.value);
	}),
}));

import {
	destroyStreamingOptimism,
	getStreamingOptimismState,
	getStreamingStartFailure,
	getStreamingStopReason,
} from "$lib/rpc/streaming-optimism.svelte";
import { dispatchStart } from "./dispatch-start";

const config = () => ({ pipeline: "rtmp" }) as never;

describe("dispatchStart", () => {
	beforeEach(() => {
		destroyStreamingOptimism();
	});

	afterEach(() => {
		destroyStreamingOptimism();
	});

	it("settles a Start that waits for video on the network input, without a failure", async () => {
		reply.value = {
			result: "waiting_for_input",
			attemptId: "att_1",
			input: "rtmp",
			success: true,
			is_streaming: false,
		};

		const refused = vi.fn();
		await dispatchStart(config, { beforeSend: () => {}, onRefused: refused });

		expect(getStreamingOptimismState()).toBe("idle");
		expect(getStreamingStopReason()).toBeUndefined();
		expect(getStreamingStartFailure()).toBeUndefined();
		expect(refused).not.toHaveBeenCalled();
	});

	it("still reports a Start the device failed", async () => {
		reply.value = {
			result: "failed",
			attemptId: "att_2",
			failure: {
				attemptId: "att_2",
				phase: "start-rpc",
				class: "engine_internal",
				retriable: false,
			},
			success: false,
			is_streaming: false,
			error: "engine_internal",
		};

		const refused = vi.fn();
		await dispatchStart(config, { beforeSend: () => {}, onRefused: refused });

		expect(getStreamingOptimismState()).toBe("idle");
		expect(getStreamingStopReason()).toBe("engine_internal");
		expect(refused).toHaveBeenCalledWith("att_2");
	});
});
