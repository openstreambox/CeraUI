// @vitest-environment jsdom
/**
 * The strip must not go on showing what the box last said once the page no
 * longer hears it: not when the connection ended behind a locked screen, and
 * not on a new connection over which the box has not said anything yet.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
	COMPILE_MS,
	compileTab,
	flushReplies,
	resetTab,
	ScriptedSocket,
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

/** A signed-in page whose box streams, with the strip's store running. */
async function streamingTab() {
	const { first, signIn } = await start();
	await signIn();
	const { destroyHudStore, getHudState } = await import(
		"$lib/stores/hud.svelte"
	);
	first.push({
		status: { is_streaming: true, stream_lifecycle: "streaming" },
	});
	await flushReplies();
	expect(getHudState()).toMatchObject({
		isStreaming: true,
		isFullyStale: false,
	});
	return { destroyHudStore, first, getHudState };
}

/** The box accepts the socket the page has dialled, and says nothing yet. */
async function acceptSocket(): Promise<ScriptedSocket> {
	const next = ScriptedSocket.instances.at(-1);
	if (next?.readyState !== ScriptedSocket.CONNECTING)
		throw new Error("The page has not dialled");
	next.open();
	await flushReplies();
	return next;
}

it("keeps a loss it has shown until the box says over the new connection what its stream does", async () => {
	const { destroyHudStore, first, getHudState } = await streamingTab();
	first.close();
	await vi.advanceTimersByTimeAsync(6_000);
	expect(getHudState().isFullyStale).toBe(true);

	const second = await acceptSocket();
	expect(getHudState()).toMatchObject({
		isConnected: true,
		isFullyStale: true,
	});

	// Gone again before it answered: still the same loss.
	second.close();
	await vi.advanceTimersByTimeAsync(0);
	expect(getHudState().isFullyStale).toBe(true);
	await vi.advanceTimersByTimeAsync(6_000);

	const third = await acceptSocket();
	third.reply("auth.login", { success: true });
	await flushReplies();
	expect(getHudState().isFullyStale).toBe(true);

	third.push({ status: { is_streaming: false, stream_lifecycle: "idle" } });
	await flushReplies();
	expect(getHudState()).toMatchObject({
		isStreaming: false,
		isFullyStale: false,
	});
	destroyHudStore();
});

it("shows nothing of a short drop, also while the box has not answered yet", async () => {
	const { destroyHudStore, first, getHudState } = await streamingTab();
	first.close();
	await vi.advanceTimersByTimeAsync(2_000);
	expect(getHudState().isFullyStale).toBe(false);

	await acceptSocket();
	await vi.advanceTimersByTimeAsync(4_000);
	expect(getHudState()).toMatchObject({
		isConnected: true,
		isFullyStale: false,
	});
	destroyHudStore();
});

it("shows and ends a loss together with the header, also one of under five seconds", async () => {
	const { destroyHudStore, first, getHudState } = await streamingTab();
	const { getConnectionLost } = await import(
		"$lib/stores/connection-ux.svelte"
	);
	const lost = () => ({
		header: getConnectionLost(),
		strip: getHudState().isFullyStale,
	});
	first.close();
	await vi.advanceTimersByTimeAsync(2_000);
	expect(lost()).toEqual({ header: false, strip: false });
	await vi.advanceTimersByTimeAsync(2_000);
	expect(lost()).toEqual({ header: true, strip: true });

	const second = await acceptSocket();
	await vi.advanceTimersByTimeAsync(2_500);
	expect(lost()).toEqual({ header: true, strip: true });
	second.reply("auth.login", { success: true });
	await flushReplies();
	expect(lost()).toEqual({ header: true, strip: true });

	second.push({ status: { is_streaming: false, stream_lifecycle: "idle" } });
	await flushReplies();
	expect(lost()).toEqual({ header: false, strip: false });
	expect(getHudState().isStreaming).toBe(false);
	destroyHudStore();
});

it("goes on showing what the box says while only the browser calls itself offline", async () => {
	const { destroyHudStore, first, getHudState } = await streamingTab();
	const { getConnectionLost } = await import(
		"$lib/stores/connection-ux.svelte"
	);
	window.dispatchEvent(new Event("offline"));
	await vi.advanceTimersByTimeAsync(4_000);
	expect(getConnectionLost()).toBe(true);
	expect(getHudState()).toMatchObject({
		isConnected: true,
		isStreaming: true,
		isFullyStale: false,
	});

	first.push({ status: { is_streaming: false, stream_lifecycle: "idle" } });
	await flushReplies();
	expect(getHudState()).toMatchObject({
		isStreaming: false,
		isFullyStale: false,
	});
	window.dispatchEvent(new Event("online"));
	destroyHudStore();
});
