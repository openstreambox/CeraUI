// @vitest-environment jsdom
/**
 * The two looking flags through the status merge. A status frame that leaves a
 * field out keeps the value the client holds, so "looking" is only lowered by
 * a frame that says `false`. The device sends that frame; this pins that the
 * merge takes it and that nothing else lowers the flag by accident.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

let captured: ((type: string, data: unknown, seq?: number) => void) | undefined;
vi.mock("$lib/rpc/client", () => ({
	rpc: {},
	rpcClient: {
		onMessage: (h: (type: string, data: unknown, seq?: number) => void) => {
			captured = h;
			return () => {};
		},
		onConnectionChange: () => () => {},
		connect: () => {},
		getSocket: () => null,
		sendLegacy: () => {},
	},
}));

import {
	getStatus,
	initSubscriptions,
	resetState,
} from "./subscriptions.svelte";

function pushStatus(status: Record<string, unknown>): void {
	if (!captured) throw new Error("message handler was never registered");
	captured("status", status);
}

function flags() {
	const status = getStatus();
	return [status?.wifi_looking, status?.modems_looking];
}

beforeEach(() => {
	resetState();
	initSubscriptions();
});

describe("the looking flags in the merged status", () => {
	it("a frame without them keeps what the snapshot said", () => {
		pushStatus({ wifi_looking: true, modems_looking: true });
		pushStatus({ is_streaming: false });
		expect(flags()).toEqual([true, true]);
	});

	it("the closing frame lowers one flag and leaves the other", () => {
		pushStatus({ wifi_looking: true, modems_looking: true });
		pushStatus({ wifi_looking: false });
		expect(flags()).toEqual([false, true]);
		pushStatus({ modems_looking: false });
		expect(flags()).toEqual([false, false]);
	});

	it("a fresh state holds neither", () => {
		pushStatus({ wifi_looking: true, modems_looking: true });
		resetState();
		initSubscriptions();
		expect(flags()).toEqual([undefined, undefined]);
	});
});
