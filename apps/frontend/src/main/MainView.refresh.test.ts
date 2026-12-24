// @vitest-environment jsdom
/**
 * Pulling the page down asks for a new page, and only the device can serve one.
 * Without the device the browser would put its own error page in place of this
 * one, which reconnects by itself. An answer that comes late must not take away
 * what the operator has begun meanwhile.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import MainView from "./MainView.svelte";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("./HudRegion.svelte", noop);
vi.mock("./navigation/MainNav.svelte", noop);
vi.mock("./navigation/MobileNav.svelte", noop);
vi.mock("./navigation/NavigationRenderer.svelte", noop);
vi.mock("./notifications/NotificationsPanel.svelte", noop);
vi.mock("./notifications/PersistentNotices.svelte", noop);

const device = vi.fn<typeof fetch>();
const reload = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	Object.defineProperty(window, "ontouchstart", {
		configurable: true,
		value: null,
	});
	render(MainView);
	vi.stubGlobal("fetch", device);
	vi.stubGlobal("location", { reload });
});

afterEach(() => {
	vi.unstubAllGlobals();
	Reflect.deleteProperty(window, "ontouchstart");
});

/** One finger from the top of the page downwards. */
async function pull() {
	const finger = (clientY: number) => ({ identifier: 1, clientY });
	await fireEvent.touchStart(document.body, { touches: [finger(60)] });
	await fireEvent.touchMove(document.body, { touches: [finger(180)] });
	await fireEvent.touchEnd(document.body, {
		touches: [],
		changedTouches: [finger(180)],
	});
}

/** A pull, until the page is done with it. */
async function pullDown() {
	await pull();
	await waitFor(() => screen.getByText("Pull to refresh"));
}

it("stays when the device does not answer", async () => {
	device.mockRejectedValue(new TypeError("Failed to fetch"));
	await pullDown();
	expect(reload).not.toHaveBeenCalled();
});

it("loads the page again when the device answers", async () => {
	device.mockResolvedValue(new Response(null, { status: 200 }));
	await pullDown();
	expect(reload).toHaveBeenCalledOnce();
});

it.each([
	["taps", () => fireEvent.click(document.body)],
	["types", () => fireEvent.input(document.body)],
	["goes back", () => fireEvent.popState(window)],
])("stays when the operator %s before the device answers", async (_, act) => {
	const answer = Promise.withResolvers<Response>();
	device.mockReturnValue(answer.promise);
	await pull();
	await waitFor(() => screen.getByText("Refreshing..."));
	await act();
	answer.resolve(new Response(null, { status: 200 }));
	await waitFor(() => screen.getByText("Pull to refresh"));
	expect(reload).not.toHaveBeenCalled();
});

it("still loads the page again when it is pulled down twice", async () => {
	const answer = Promise.withResolvers<Response>();
	device.mockReturnValue(answer.promise);
	await pull();
	await pull();
	answer.resolve(new Response(null, { status: 200 }));
	await waitFor(() => screen.getByText("Pull to refresh"));
	expect(reload).toHaveBeenCalledOnce();
});
