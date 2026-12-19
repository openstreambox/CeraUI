// @vitest-environment jsdom
/**
 * A tab that was away when the device withdrew a standing notice.
 *
 * A withdrawal reaches the tabs connected at that moment. A tab that was
 * disconnected then (a phone asleep, a Wi-Fi change) hears of it at its next
 * sign-in: the replay names the backend process it comes from and is that
 * process's complete standing list, so a notice the same process published and
 * no longer lists is gone. Another process's notices, notices sent to this page
 * alone and toasts are not the replay's to withdraw. Driven through the real
 * socket ingestion and the notice band.
 */
import type { Notification } from "@ceraui/rpc/schemas";
import { cleanup, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const handlers = vi.hoisted(
	() =>
		({}) as {
			message?: (type: string, data: unknown) => void;
			connection?: (state: string) => void;
		},
);

vi.mock("$lib/rpc/client", () => ({
	rpc: { notifications: { dismiss: () => Promise.resolve({}) } },
	rpcClient: {
		onMessage: (fn: (type: string, data: unknown) => void) => {
			handlers.message = fn;
		},
		onConnectionChange: (fn: (state: string) => void) => {
			handlers.connection = fn;
		},
		connect: () => undefined,
		getSocket: () => undefined,
		isAwaitingSignIn: () => false,
		sendLegacy: () => undefined,
	},
}));
vi.mock("$lib/helpers/SystemHelper", () => ({
	getDeviceLog: vi.fn(),
	getSystemLog: vi.fn(),
}));
vi.mock("$lib/stores/navigation-lazy", () => ({
	navigateToDestination: () => undefined,
}));

import { initSubscriptions, resetState } from "$lib/rpc/subscriptions.svelte";
import {
	clearNotifications,
	getActive,
	getPersistent,
} from "$lib/stores/notifications.svelte";
import PersistentNotices from "$main/notifications/PersistentNotices.svelte";
import {
	installMediaQueries,
	type MediaQueryControl,
} from "./helpers/media-query";

const PROCESS = "process-a";
const RESTARTED = "process-b";
const ARRIVED = 1_800_000_000_000;

function standing(
	name: string,
	revision: number,
	publisher = PROCESS,
): Notification {
	return {
		name,
		type: "error",
		msg: `${name} text`,
		is_dismissable: true,
		is_persistent: true,
		duration: 0,
		revision,
		publisher,
	};
}

// What the device sends one page only: no revision and no publisher.
const RELOAD: Notification = {
	name: "ui-out-of-date",
	type: "error",
	msg: "This page is out of date. Reload to continue.",
	is_dismissable: true,
	is_persistent: true,
	duration: 0,
};
const TOAST: Notification = {
	name: "start_error",
	type: "error",
	msg: "The stream did not start.",
	is_dismissable: true,
	is_persistent: false,
	duration: 10,
};

let media: MediaQueryControl;

function deliver(data: unknown): void {
	handlers.message?.("notification", data);
	flushSync();
}

/** The sign-in of a socket: the device's standing list, named by its process. */
function signIn(publisher: string | undefined, list: Notification[]): void {
	handlers.connection?.("connected");
	deliver({
		replay: true,
		show: list,
		...(publisher !== undefined ? { publisher } : {}),
	});
}

function away(): void {
	handlers.connection?.("disconnected");
	flushSync();
}

function shown(): string[] {
	return screen
		.queryAllByTestId("persistent-notice")
		.map((item) => item.getAttribute("data-notification") ?? "")
		.sort();
}

beforeEach(() => {
	media = installMediaQueries((query) => query === "(min-width: 1024px)");
	resetState();
	clearNotifications();
	initSubscriptions();
	away();
});

afterEach(() => {
	cleanup();
	media.restore();
	vi.restoreAllMocks();
});

describe("a tab that signs in again after the device withdrew a notice", () => {
	it("stops showing the notice the device withdrew while it was away", () => {
		signIn(PROCESS, [
			standing("autostart_failed", 4),
			standing("hdmi_error", 5),
		]);
		render(PersistentNotices);
		expect(shown()).toEqual(["autostart_failed", "hdmi_error"]);

		// The device withdraws the first one while this tab has no socket.
		away();
		signIn(PROCESS, [standing("hdmi_error", 5)]);

		expect(shown()).toEqual(["hdmi_error"]);
	});

	it("shows no band when the device holds nothing any more", () => {
		signIn(PROCESS, [standing("autostart_failed", 4)]);
		render(PersistentNotices);
		expect(shown()).toEqual(["autostart_failed"]);

		away();
		signIn(PROCESS, []);

		expect(screen.queryByTestId("persistent-notices")).toBeNull();
	});

	it("stops showing a notice that arrived live and was withdrawn while it was away", () => {
		signIn(PROCESS, []);
		render(PersistentNotices);
		deliver({ show: [standing("autostart_failed", 4)] });
		expect(shown()).toEqual(["autostart_failed"]);

		away();
		signIn(PROCESS, []);

		expect(shown()).toEqual([]);
	});

	it("does so on a box on a phone too", () => {
		handlers.message?.("status", { phone_box: true });
		signIn(PROCESS, [standing("autostart_failed", 4)]);
		render(PersistentNotices);
		expect(shown()).toEqual(["autostart_failed"]);

		away();
		signIn(PROCESS, [standing("hdmi_error", 5)]);

		expect(shown()).toEqual([]);
	});
});

describe("a tab that was open across a backend restart", () => {
	it("follows the new process's list for what that process raised itself", () => {
		signIn(PROCESS, [standing("ceralive_update", 7)]);
		render(PersistentNotices);

		away();
		signIn(RESTARTED, [standing("ceralive_update", 1, RESTARTED)]);
		expect(shown()).toEqual(["ceralive_update"]);

		// The new process withdraws its own notice while the tab is away again.
		away();
		signIn(RESTARTED, []);

		expect(shown()).toEqual([]);
	});

	it("drops the new process's withdrawn notice and keeps the earlier process's", () => {
		signIn(PROCESS, [standing("ceralive_update", 7)]);
		render(PersistentNotices);
		away();
		signIn(RESTARTED, []);
		deliver({ show: [standing("hdmi_error", 1, RESTARTED)] });
		expect(shown()).toEqual(["ceralive_update", "hdmi_error"]);

		away();
		signIn(RESTARTED, []);

		expect(shown()).toEqual(["ceralive_update"]);
	});

	it("lets the device take an earlier process's notice out by name after the replay", () => {
		signIn(PROCESS, [
			standing("autostart_failed", 4),
			standing("ceralive_update", 7),
		]);
		render(PersistentNotices);
		const kept = screen
			.getAllByTestId("persistent-notice")
			.find(
				(row) => row.getAttribute("data-notification") === "ceralive_update",
			);

		// The restarted backend's list is empty; it follows it with a removal by name.
		away();
		signIn(RESTARTED, []);
		expect(shown()).toEqual(["autostart_failed", "ceralive_update"]);
		deliver({ remove: [{ id: "autostart_failed", revision: 1 }] });
		expect(shown()).toEqual(["ceralive_update"]);

		// The same sign-in again neither brings it back nor touches the other row.
		away();
		signIn(RESTARTED, []);
		expect(shown()).toEqual(["ceralive_update"]);
		deliver({ remove: [{ id: "autostart_failed", revision: 2 }] });

		expect(shown()).toEqual(["ceralive_update"]);
		expect(screen.getByTestId("persistent-notice")).toBe(kept);
	});
});

describe("what a sign-in replay leaves alone", () => {
	it("keeps a notice the device still holds unchanged in place, without a second announcement", () => {
		signIn(PROCESS, []);
		render(PersistentNotices);
		const clock = vi.spyOn(Date, "now").mockReturnValue(ARRIVED);
		deliver({ show: [standing("autostart_failed", 4)] });
		clock.mockReturnValue(ARRIVED + 90_000);
		const region = screen.getByRole("status");
		const row = screen.getByTestId("persistent-notice");
		const text = row.textContent;
		const changes: MutationRecord[] = [];
		const observer = new MutationObserver((records) =>
			changes.push(...records),
		);
		observer.observe(region, {
			childList: true,
			characterData: true,
			subtree: true,
		});

		away();
		signIn(PROCESS, [standing("autostart_failed", 4)]);
		changes.push(...observer.takeRecords());
		observer.disconnect();

		expect(screen.getByRole("status")).toBe(region);
		expect(screen.getByTestId("persistent-notice")).toBe(row);
		expect(row.textContent).toBe(text);
		expect(changes).toEqual([]);
		// The entry itself was not taken out and put back: it keeps its arrival.
		expect(getPersistent()).toMatchObject([
			{ name: "autostart_failed", receivedAt: ARRIVED, arrivedLive: true },
		]);
	});

	it("keeps the notices the device sent to this page alone", () => {
		signIn(PROCESS, [standing("hdmi_error", 5)]);
		render(PersistentNotices);
		deliver({ show: [RELOAD] });
		expect(shown()).toEqual(["hdmi_error", "ui-out-of-date"]);

		away();
		signIn(PROCESS, [standing("hdmi_error", 5)]);

		expect(shown()).toEqual(["hdmi_error", "ui-out-of-date"]);
	});

	it("keeps a toast that is on screen", () => {
		signIn(PROCESS, []);
		deliver({
			show: [TOAST, { ...TOAST, name: "published", publisher: PROCESS }],
		});

		away();
		signIn(PROCESS, []);

		expect(
			getActive()
				.map((entry) => entry.name)
				.sort(),
		).toEqual(["published", "start_error"]);
	});

	it("keeps what an earlier backend process raised: a restarted one has not looked yet", () => {
		signIn(PROCESS, [standing("ceralive_update", 7)]);
		render(PersistentNotices);
		const row = screen.getByTestId("persistent-notice");

		// The backend restarts. Its list starts empty and says nothing about the
		// conditions the previous process had found.
		away();
		signIn(RESTARTED, []);
		expect(shown()).toEqual(["ceralive_update"]);

		// The new process raises the notice itself: the same row.
		deliver({ show: [standing("ceralive_update", 1, RESTARTED)] });
		expect(screen.getByTestId("persistent-notice")).toBe(row);
	});

	it("only adds when the replay does not name its process", () => {
		signIn(PROCESS, [standing("autostart_failed", 4)]);
		render(PersistentNotices);

		away();
		signIn(undefined, [standing("hdmi_error", 5)]);

		expect(shown()).toEqual(["autostart_failed", "hdmi_error"]);
	});

	it("never reads a live frame as the complete list", () => {
		signIn(PROCESS, [standing("autostart_failed", 4)]);
		render(PersistentNotices);

		deliver({ show: [standing("hdmi_error", 5)], publisher: PROCESS });

		expect(shown()).toEqual(["autostart_failed", "hdmi_error"]);
	});
});

describe("a box on a phone", () => {
	it("still leaves out the capture and engine notices a replay lists", () => {
		handlers.message?.("status", { phone_box: true });
		signIn(PROCESS, [
			standing("hdmi_error", 5),
			standing("autostart_failed", 4),
		]);
		render(PersistentNotices);
		expect(shown()).toEqual(["autostart_failed"]);

		away();
		signIn(PROCESS, [
			standing("hdmi_error", 5),
			standing("autostart_failed", 4),
		]);

		expect(shown()).toEqual(["autostart_failed"]);
	});
});
