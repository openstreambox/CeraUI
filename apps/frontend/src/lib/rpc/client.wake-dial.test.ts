// @vitest-environment jsdom
/**
 * A page that comes back on screen, or a browser that has a network again, dials
 * at once instead of sitting out the reconnect backoff (up to 39 s) next to a
 * device that is reachable.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
	COMPILE_MS,
	compileTab,
	flushReplies,
	resetTab,
	ScriptedSocket,
	start,
} from "../../tests/harness/scripted-socket";

vi.mock("../env", () => ({ getRpcSocketUrl: () => "ws://test.local/ws" }));

const count = () => ScriptedSocket.instances.length;
const latest = () => {
	const socket = ScriptedSocket.instances.at(-1);
	if (!socket) throw new Error("No WebSocket");
	return socket;
};

function setVisible(visible: boolean) {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => (visible ? "visible" : "hidden"),
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

/** The device is off: every dial is refused at once, until the wait is at its longest. */
async function longOutage(socket: ScriptedSocket) {
	socket.close();
	for (let refused = 0; refused < 8; refused++) {
		const before = count();
		while (count() === before) await vi.advanceTimersByTimeAsync(250);
		latest().close();
	}
}

beforeAll(compileTab, COMPILE_MS);
beforeEach(() => {
	resetTab();
	setVisible(true);
});
afterEach(async () => {
	const { rpcClient } = await import("$lib/rpc/client");
	rpcClient.disconnect();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(document, "visibilityState");
});

it.each([
	["the page is shown again", () => setVisible(true)],
	["the page is restored", () => window.dispatchEvent(new Event("pageshow"))],
	["the network returns", () => window.dispatchEvent(new Event("online"))],
] as const)(
	"dials at once when %s after a long outage",
	async (_name, wake) => {
		const { first, signIn } = await start();
		await signIn();
		await longOutage(first);
		const before = count();

		wake();
		expect(count()).toBe(before + 1);
		latest().open();
		await flushReplies();
		// The new socket is signed in by the page itself, as on every reconnect.
		expect(latest().request("auth.login")).toBeDefined();
	},
);

it("opens one socket for several wake events and none beside an open one", async () => {
	const { first, signIn } = await start();
	await signIn();
	window.dispatchEvent(new Event("online"));
	setVisible(true);
	expect(count()).toBe(1);

	await longOutage(first);
	const before = count();
	setVisible(true);
	window.dispatchEvent(new Event("pageshow"));
	window.dispatchEvent(new Event("online"));
	expect(count()).toBe(before + 1);
	latest().open();
	window.dispatchEvent(new Event("online"));
	await vi.advanceTimersByTimeAsync(500);
	expect(count()).toBe(before + 1);
});

it("does not dial for a page that is being hidden", async () => {
	const { first, signIn } = await start();
	await signIn();
	await longOutage(first);
	const before = count();
	setVisible(false);
	expect(count()).toBe(before);
});

it.each([
	["the page is shown again", () => setVisible(true)],
	[
		"Retry is tapped",
		async () => {
			const { retryConnection } = await import(
				"$lib/stores/connection-ux.svelte"
			);
			retryConnection();
		},
	],
] as const)(
	"dials again after a second when %s and that dial fails",
	async (_name, wake) => {
		const { first, signIn } = await start();
		await signIn();
		await longOutage(first);
		const before = count();

		await wake();
		expect(count()).toBe(before + 1);
		latest().close();
		await vi.advanceTimersByTimeAsync(1300);
		expect(count()).toBe(before + 2);
	},
);
