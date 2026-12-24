// @vitest-environment jsdom
/**
 * What the band under the header says while the page is without the device. The
 * real `connection-ux` store stamps the drop and runs its own grace clock; only
 * the transport's edges and the clock are driven by hand.
 */
import { m } from "@ceraui/i18n/svelte";
import { render } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ConnectionState } from "$lib/rpc/client";

const link = vi.hoisted(() => ({
	state: "connected" as ConnectionState,
	handlers: new Set<(state: ConnectionState) => void>(),
}));

vi.mock("$lib/rpc/client", () => ({
	rpcClient: {
		getConnectionState: () => link.state,
		onConnectionChange: (handler: (state: ConnectionState) => void) => {
			link.handlers.add(handler);
			return () => {
				link.handlers.delete(handler);
			};
		},
		connect: () => undefined,
	},
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConnectionState: () => link.state,
	getIsConnected: () => link.state === "connected",
}));
vi.mock("$lib/stores/offline-state.svelte", () => ({
	getShouldShowOfflinePage: () => false,
}));
vi.mock("$lib/stores/pwa.svelte", () => ({ getIsOnline: () => true }));

import DisconnectedBanner from "./DisconnectedBanner.svelte";

function emit(state: ConnectionState): void {
	link.state = state;
	for (const handler of [...link.handlers]) handler(state);
}

beforeEach(() => {
	vi.useFakeTimers();
	emit("connected");
});

afterEach(() => {
	emit("connected");
	vi.useRealTimers();
});

it("says that the page shows the last known state once a drop outlasts the grace", async () => {
	const { container } = render(DisconnectedBanner);
	const band = () => container.querySelector("[data-disconnect-banner]");

	emit("disconnected");
	await vi.advanceTimersByTimeAsync(2_500);
	expect(band()).toBeNull();

	await vi.advanceTimersByTimeAsync(1_000);
	expect(band()?.getAttribute("data-disconnect-banner")).toBe("reconnecting");
	expect(band()?.getAttribute("role")).toBe("status");
	expect(band()?.textContent?.trim()).toBe(m["connection.lastKnown"]());

	emit("connected");
	await vi.advanceTimersByTimeAsync(0);
	expect(band()).toBeNull();
});
