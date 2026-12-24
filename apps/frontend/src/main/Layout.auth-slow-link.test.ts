// @vitest-environment jsdom
import { setLocale } from "@ceraui/i18n/svelte";
import { render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import type { ConnectionState } from "../lib/rpc/client";
import {
	clearAuthInteraction,
	getAuthStatus,
	setAuthStatus,
} from "../lib/stores/auth-status.svelte";
import {
	markSessionExpired,
	RECONNECT_BANNER_GRACE_MS,
} from "../lib/stores/connection-ux.svelte";
import { resetAuthFeeds } from "./__fixtures__/auth-feed.svelte";
import Layout from "./Layout.svelte";

// The real Layout, sign-in form, sign-in store and connection clock over a
// socket the test opens itself.
const link = vi.hoisted(() => {
	const listeners = new Set<(state: ConnectionState) => void>();
	return {
		state: "disconnected" as ConnectionState,
		login: vi.fn(),
		listeners,
		set(next: ConnectionState) {
			this.state = next;
			for (const listener of [...listeners]) listener(next);
		},
	};
});
vi.mock("$lib/rpc/client", () => ({
	rpc: {
		auth: { login: (input: unknown) => link.login(input) },
		ui: { heartbeat: async () => ({ success: true }) },
	},
	rpcClient: {
		setSessionActive: () => undefined,
		isConnected: () => link.state === "connected",
		getConnectionState: () => link.state,
		onConnectionChange: (listener: (state: ConnectionState) => void) => {
			link.listeners.add(listener);
			return () => link.listeners.delete(listener);
		},
	},
}));
vi.mock("$lib/rpc", async () => ({
	rpc: (await import("../lib/rpc/client")).rpc,
}));
vi.mock("$lib/rpc/subscriptions.svelte", async () => ({
	clearPasswordSetup: vi.fn(),
	getStatus: (await import("./__fixtures__/auth-feed.svelte")).getStatusFeed,
	getNotifications: (await import("./__fixtures__/auth-feed.svelte"))
		.getNotificationsFeed,
	getUpdating: () => null,
	getUpdateState: () => undefined,
}));
vi.mock("$lib/stores/offline-state.svelte", async () => ({
	getShouldShowOfflinePage: (await import("./__fixtures__/auth-feed.svelte"))
		.getOfflineFeed,
	getConnectionState: () => link.state,
}));
const noop = vi.hoisted(() => async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("./MainView.svelte", noop);
vi.mock("./DisconnectedBanner.svelte", noop);
vi.mock("./layout/LayoutToastHost.svelte", noop);
vi.mock("./layout/UpdateBanner.svelte", noop);
vi.mock("./layout/UpdateOrchestratorBadge.svelte", noop);
vi.mock("$lib/components/updating-overlay.svelte", noop);
vi.mock("$lib/components/custom/pwa", async () => ({
	OfflinePage: (await import("../tests/fixtures/OfflinePageStub.svelte"))
		.default,
	PWAStatus: (await import("../tests/fixtures/Noop.svelte")).default,
}));

const PHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";

/** A phone showing the page from its home screen, or in a browser tab. */
function phone(homeScreen: boolean) {
	vi.stubGlobal("navigator", {
		...Object.fromEntries(
			["language", "languages", "onLine"].map((key) => [
				key,
				navigator[key as "language"],
			]),
		),
		userAgent: PHONE,
		standalone: homeScreen,
	});
}

beforeAll(() => {
	window.matchMedia = vi.fn().mockImplementation((query: string) => ({
		matches: false,
		media: query,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	}));
});
beforeEach(() => {
	vi.useFakeTimers();
	setAuthStatus(false);
	resetAuthFeeds();
	link.login.mockReset();
	link.set("disconnected");
	localStorage.clear();
	localStorage.setItem("auth", "remembered-token");
});
afterEach(() => {
	setLocale("en");
	clearAuthInteraction();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const timedOut = () => screen.queryByTestId("auth-timeout");
const passwordField = () => screen.queryByLabelText("Password");

describe("a remembered sign-in over a slow link", () => {
	it.each([
		{ page: "home screen", homeScreen: true },
		{ page: "browser tab", homeScreen: false },
	])(
		"signs in by itself when the socket opens late ($page)",
		async ({ homeScreen }) => {
			phone(homeScreen);
			link.login.mockResolvedValue({ success: true });
			link.set("connecting");
			render(Layout);

			await vi.advanceTimersByTimeAsync(2000);
			link.set("connected");
			await vi.advanceTimersByTimeAsync(100);

			expect(link.login).toHaveBeenCalledExactlyOnceWith({
				token: "remembered-token",
				persistent_token: true,
			});
			expect(getAuthStatus()).toBe(true);
			expect(timedOut()).toBeNull();
		},
	);

	it("signs in by itself when the socket opens after the connection grace", async () => {
		phone(true);
		link.login.mockResolvedValue({ success: true });
		link.set("connecting");
		render(Layout);

		await vi.advanceTimersByTimeAsync(RECONNECT_BANNER_GRACE_MS + 3000);
		link.set("connected");
		await vi.advanceTimersByTimeAsync(100);

		expect(link.login).toHaveBeenCalledTimes(1);
		expect(getAuthStatus()).toBe(true);
	});

	it.each([true, false])(
		"does not call a sign-in failed that is 1.6 s under way (home screen %s)",
		async (homeScreen) => {
			phone(homeScreen);
			link.login.mockReturnValue(new Promise(() => {}));
			link.set("connected");
			render(Layout);

			await vi.advanceTimersByTimeAsync(1600);

			expect(link.login).toHaveBeenCalledTimes(1);
			expect(timedOut()).toBeNull();
			expect(screen.queryByTestId("auth-check-spinner")).not.toBeNull();
		},
	);

	it("says that it is loading in the page's language", async () => {
		setLocale("de");
		link.login.mockReturnValue(new Promise(() => {}));
		link.set("connected");
		render(Layout);
		await tick();

		expect(
			screen.getByTestId("auth-check-spinner").nextElementSibling?.textContent,
		).toBe("Laden...");
	});

	it("asks for the password after a late sign-in has expired", async () => {
		const answer = Promise.withResolvers<{ success: boolean }>();
		link.login.mockReturnValue(answer.promise);
		link.set("connected");
		render(Layout);
		await vi.advanceTimersByTimeAsync(4000);
		expect(timedOut()).not.toBeNull();
		answer.resolve({ success: true });
		await vi.advanceTimersByTimeAsync(100);
		expect(getAuthStatus()).toBe(true);

		markSessionExpired();
		await tick();

		expect(timedOut()).toBeNull();
		expect(passwordField()).not.toBeNull();
	});

	it("asks for the password when the device refuses the token late", async () => {
		const answer = Promise.withResolvers<{ success: boolean }>();
		link.login.mockReturnValue(answer.promise);
		link.set("connected");
		render(Layout);
		await vi.advanceTimersByTimeAsync(4000);
		answer.resolve({ success: false });
		await vi.advanceTimersByTimeAsync(100);

		expect(localStorage.getItem("auth")).toBeNull();
		expect(timedOut()).toBeNull();
		await waitFor(() => expect(passwordField()).not.toBeNull());
	});
});
