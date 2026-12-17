// @vitest-environment jsdom
/**
 * stopStreaming and the tab's write lane: which Stop marks waiting layout edits
 * as save-only.
 *
 * Only the press does. A Stop the watchdog sends again, and a Stop that was
 * refused while a new socket signed in and is sent once the session is back,
 * are the same press: an edit made after it still follows the session when it
 * is sent, so it applies to a stream that is still live.
 */
import type { StreamingSetConfigOutput } from "@ceraui/rpc/schemas";
import { afterEach, expect, it, vi } from "vitest";

const device = vi.hoisted(() => ({
	awaitingSignIn: false,
	log: [] as unknown[][],
	answers: [] as Array<{
		resolve: (result: unknown) => void;
		reject: (error: unknown) => void;
	}>,
}));
const held = vi.hoisted(
	() => (name: string) => (input?: unknown, onSent?: () => void) => {
		device.log.push(input === undefined ? [name] : [name, input]);
		onSent?.();
		return new Promise((resolve, reject) => {
			device.answers.push({ resolve, reject });
		});
	},
);
vi.mock("$lib/rpc/client", () => ({
	rpc: { streaming: { stop: held("stop"), setConfig: held("setConfig") } },
	rpcClient: { isAwaitingSignIn: () => device.awaitingSignIn },
}));
vi.mock("$lib/stores/auth-status.svelte", () => ({
	createPassword: vi.fn(),
	getSessionToken: () => "session",
}));
vi.mock("$lib/stores/notifications.svelte", () => ({ push: vi.fn() }));
vi.mock("svelte-sonner", () => ({ toast: { error: vi.fn() } }));

import { NotSentError } from "$lib/rpc/rpc-error";
import { flushStopIntent } from "$lib/rpc/stop-intent";
import {
	sendCompositionWrite,
	sendSessionTransition,
} from "$lib/streaming/compositionWrites.svelte";

import { stopStreaming } from "./SystemHelper";

const SAVED: StreamingSetConfigOutput = { success: true, applied: {} };
const STOP_FAILED = { success: false, result: "stop_failed" };
const A = { x: 0.1, y: 0.1, width: 0.3, height: 0.3 };

// The device keeps reporting a live stream: neither Stop below ends it.
const streaming = () => true;
const edit = (input: Parameters<typeof sendCompositionWrite>[0]) =>
	sendCompositionWrite(input, streaming);

/** Answer the oldest request the device holds, once `logged` requests reached it. */
async function answer(result: unknown, logged: number) {
	await vi.waitFor(() => expect(device.log).toHaveLength(logged));
	device.answers.shift()?.resolve(result);
}

afterEach(async () => {
	await sendSessionTransition("idle", async () => ({ success: true }));
	device.awaitingSignIn = false;
	device.log.length = 0;
	device.answers.length = 0;
	vi.restoreAllMocks();
});

it("a Stop the watchdog sends again marks no edit made since the press", async () => {
	const pressed = stopStreaming();
	const moved = edit({ composition_rect: A });
	const resent = stopStreaming(undefined, undefined, "stop-resend");

	await answer(STOP_FAILED, 2);
	await pressed;
	await answer(STOP_FAILED, 2);
	await resent;
	await answer(SAVED, 3);
	await moved;

	expect(device.log).toEqual([
		["stop"],
		["stop"],
		["setConfig", { composition_rect: A, apply_now: true }],
	]);
});

it("a Stop sent once the session is signed in again marks no edit made since the press", async () => {
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	device.awaitingSignIn = true;
	const pressed = stopStreaming();
	// The client refuses to replay a Stop while the new socket signs in.
	await vi.waitFor(() => expect(device.answers).toHaveLength(1));
	device.answers.shift()?.reject(new NotSentError("reconnected"));
	await Promise.resolve();
	await Promise.resolve();

	// Signed in again. One edit is on the wire and one waits behind it when the
	// kept Stop is sent.
	device.awaitingSignIn = false;
	const dimmed = edit({ composition_patch: { alpha: 0.2 } });
	const moved = edit({ composition_rect: A });
	await vi.waitFor(() => expect(device.log).toHaveLength(2));
	flushStopIntent(true);

	await answer(SAVED, 2);
	await dimmed;
	await answer(SAVED, 3);
	await moved;
	await answer(STOP_FAILED, 4);
	await pressed;

	expect(device.log).toEqual([
		["stop"],
		["setConfig", { composition_patch: { alpha: 0.2 }, apply_now: true }],
		["setConfig", { composition_rect: A, apply_now: true }],
		["stop"],
	]);
});
