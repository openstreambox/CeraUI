// @vitest-environment jsdom
/**
 * The phone lost every network, so the full "You're offline" page is up, and
 * then has one again. The real transport, subscriptions and stores on a
 * scripted link: the page must reach the box by itself, without the reload that
 * costs a streamer the sign-in when "Remember me" is off.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
	COMPILE_MS,
	compileTab,
	resetTab,
	ScriptedSocket,
	start,
} from "../../tests/harness/scripted-socket";

vi.mock("$lib/env", () => ({ getRpcSocketUrl: () => "ws://test.local/ws" }));

const realLocation = window.location;
const reload = vi.fn();
let network = true;

/** A socket that opens or fails by itself, as the phone's network allows. */
class NetworkSocket extends ScriptedSocket {
	constructor() {
		super();
		setTimeout(() => (network ? this.open() : this.close()), 20);
	}
}

function setNetwork(up: boolean) {
	network = up;
	Object.defineProperty(navigator, "onLine", {
		configurable: true,
		get: () => up,
	});
	window.dispatchEvent(new Event(up ? "online" : "offline"));
}

beforeAll(async () => {
	await compileTab();
	await import("./offline-state.svelte");
}, COMPILE_MS);

beforeEach(() => {
	resetTab();
	reload.mockClear();
	network = true;
	Object.defineProperty(window, "location", {
		configurable: true,
		value: { origin: realLocation.origin, hostname: "10.42.0.1", reload },
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(() =>
			network
				? Promise.resolve(new Response(null, { status: 200 }))
				: Promise.reject(new TypeError("Failed to fetch")),
		),
	);
});

afterEach(async () => {
	const { rpcClient } = await import("$lib/rpc/client");
	rpcClient.disconnect();
	(await import("./offline-state.svelte")).cleanup();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(navigator, "onLine");
	Object.defineProperty(window, "location", {
		configurable: true,
		value: realLocation,
	});
});

it("leaves a start without its language file to that file's own reload", async () => {
	vi.useFakeTimers();
	// Any answer counts for the poll, also a gateway's error while the box restarts.
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 502 })),
	);
	const { resetOfflineDetection } = await import("./offline-state.svelte");
	window.__ceraReloadPending = true;
	window.dispatchEvent(new Event("offline"));
	await vi.advanceTimersByTimeAsync(20_000);
	window.__ceraReloadPending = undefined;
	expect(reload).not.toHaveBeenCalled();

	resetOfflineDetection();
	window.dispatchEvent(new Event("offline"));
	await vi.advanceTimersByTimeAsync(20_000);
	expect(reload).toHaveBeenCalled();
});

it("reaches the box at once and does not reload", async () => {
	const { first, signIn } = await start();
	await signIn(false);
	const { rpcClient } = await import("$lib/rpc/client");
	const { getShouldShowOfflinePage } = await import("./offline-state.svelte");
	await vi.advanceTimersByTimeAsync(5_000);
	vi.stubGlobal("WebSocket", NetworkSocket);

	setNetwork(false);
	first.close();
	// The recovery poll looks 8 s after the loss for the first time.
	await vi.advanceTimersByTimeAsync(7_900);
	expect(getShouldShowOfflinePage()).toBe(true);

	setNetwork(true);
	await vi.advanceTimersByTimeAsync(400);

	expect(reload).not.toHaveBeenCalled();
	expect(rpcClient.isConnected()).toBe(true);
	expect(getShouldShowOfflinePage()).toBe(false);
});
