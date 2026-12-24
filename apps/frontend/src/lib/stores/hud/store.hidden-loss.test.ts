// @vitest-environment jsdom
/**
 * The connection ends while the phone is locked and the box is idle. When the
 * phone is unlocked the strip must say that it no longer hears the box, not go
 * on showing what the box last said.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
	COMPILE_MS,
	compileTab,
	flushReplies,
	resetTab,
	start,
} from "../../../tests/harness/scripted-socket";

vi.mock("$lib/env", () => ({ getRpcSocketUrl: () => "ws://test.local/ws" }));

function setHidden(hidden: boolean) {
	Object.defineProperty(document, "hidden", {
		configurable: true,
		get: () => hidden,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeAll(async () => {
	await compileTab();
	await import("$lib/stores/hud.svelte");
}, COMPILE_MS);
beforeEach(resetTab);
afterEach(async () => {
	const { rpcClient } = await import("$lib/rpc/client");
	rpcClient.disconnect();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(document, "hidden");
});

it("says offline at once when the connection ended behind a locked screen", async () => {
	const { first, signIn } = await start();
	await signIn();
	const { destroyHudStore, getHudState } = await import(
		"$lib/stores/hud.svelte"
	);
	first.push({ status: { is_streaming: false, stream_lifecycle: "idle" } });
	await flushReplies();
	expect(getHudState().isFullyStale).toBe(false);

	setHidden(true);
	first.close();
	await vi.advanceTimersByTimeAsync(60_000);
	setHidden(false);
	await flushReplies();

	expect(getHudState().isConnected).toBe(false);
	expect(getHudState().isFullyStale).toBe(true);
	destroyHudStore();
});
