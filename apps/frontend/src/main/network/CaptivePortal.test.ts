// @vitest-environment jsdom
import { m } from "@ceraui/i18n/svelte";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotSentError } from "$lib/rpc/rpc-error";

import CaptivePortal from "./CaptivePortal.svelte";

const { portal } = vi.hoisted(() => ({ portal: vi.fn() }));
vi.mock("$lib/rpc/client", () => ({ rpc: { wifi: { portal } } }));

const PAGE = "http://10.1.0.1:8880/guest/s/default/";
const PROXY = {
	host: "192.168.50.1",
	port: 40123,
	username: "box",
	password: "one-time",
};
const WINDOW = { phase: "signing_in", conn: "hotel", secondsLeft: 600 };
type AppHost = {
	captivePortalSignIn?: { postMessage(message: string): void };
};

function mount(props: Record<string, unknown> = {}) {
	const view = render(CaptivePortal, {
		props: {
			device: "2",
			incarnation: "venue-2",
			conn: "hotel",
			captive: true,
			offline: false,
			...props,
		},
	});
	return {
		...view,
		row: () => view.queryByTestId("wifi-sign-in-2"),
		press: (name: string) =>
			fireEvent.click(view.getByRole("button", { name })),
	};
}

/** The box answers each action; asking for the state repeats the last answer. */
function box(answers: Partial<Record<"start" | "finish", unknown>>) {
	let state: unknown = { phase: "idle" };
	portal.mockImplementation(({ action }: { action: string }) => {
		if (action === "status") return Promise.resolve(state);
		const answer = answers[action as "start" | "finish"];
		if (answer instanceof Error) return Promise.reject(answer);
		state = answer;
		return Promise.resolve(answer);
	});
	return (next: unknown) => {
		state = next;
	};
}

function newTab() {
	const tab = {
		opener: window as Window | null,
		document: document.implementation.createHTMLDocument(),
		location: { href: "about:blank" },
		close: vi.fn(),
	};
	const open = vi
		.spyOn(window, "open")
		.mockReturnValue(tab as unknown as Window);
	return { tab, open };
}

const started = () =>
	portal.mock.calls.map(([input]) => input).filter((i) => i.action === "start");

beforeEach(() => {
	portal.mockReset();
	portal.mockResolvedValue({ phase: "idle" });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	delete (window as AppHost).captivePortalSignIn;
});

describe("the line that says why this Wi-Fi does not help", () => {
	it("is absent, and asks the box only once, while no sign-in page is there", async () => {
		vi.useFakeTimers();
		const { container } = mount({ captive: false });
		await vi.advanceTimersByTimeAsync(20_000);
		expect(container.textContent).toBe("");
		expect(portal.mock.calls).toEqual([[{ action: "status" }]]);
	});

	it("names the box as offline only when nothing else carries it", async () => {
		const view = mount();
		expect(view.row()?.textContent).toContain(m["network.portal.needed"]());
		await view.rerender({ offline: true });
		expect(view.row()?.textContent).toContain(
			m["network.portal.neededOffline"](),
		);
	});

	it("keeps asking while there is a sign-in page or a sign-in", async () => {
		vi.useFakeTimers();
		const say = box({});
		const view = mount();
		await vi.advanceTimersByTimeAsync(0);
		expect(view.row()?.dataset["view"]).toBe("needed");
		// Started in another tab of this device.
		say(WINDOW);
		await vi.advanceTimersByTimeAsync(3_000);
		expect(view.row()?.dataset["view"]).toBe("signing_in");
		await view.rerender({ captive: false });
		expect(view.row()?.dataset["view"]).toBe("signing_in");
		portal.mockClear();
		await vi.advanceTimersByTimeAsync(9_000);
		expect(portal).toHaveBeenCalledTimes(3);
	});
});

describe("a browser on the box's own Wi-Fi", () => {
	it("opens the hotel's page in a new tab with one press", async () => {
		const { tab, open } = newTab();
		box({ start: { ...WINDOW, page: PAGE } });
		const view = mount();
		await view.press("Sign the box in");
		expect(open).toHaveBeenCalledTimes(1);
		expect(tab.opener).toBeNull();
		await waitFor(() => expect(tab.location.href).toBe(PAGE));
		expect(started()).toEqual([
			{ action: "start", radio: 2, incarnation: "venue-2" },
		]);
		tab.location.href = "about:blank";
		await view.press("Open the sign-in page");
		expect(open).toHaveBeenCalledTimes(2);
		expect(tab.location.href).toBe(PAGE);
	});

	it("falls back to a plain page when the hotel's own address is unknown", async () => {
		const { tab } = newTab();
		box({ start: WINDOW });
		const view = mount();
		await view.press("Sign the box in");
		await waitFor(() =>
			expect(tab.location.href).toBe("http://www.gstatic.com/generate_204"),
		);
	});

	it("opens the page in place where an app has no tabs", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const inPlace = () =>
			open.mock.calls.filter(([, target]) => target === "_self");
		box({ start: { ...WINDOW, page: PAGE } });
		const view = mount();
		await view.press("Sign the box in");
		await waitFor(() => expect(inPlace()).toEqual([[PAGE, "_self"]]));
		await view.press("Open the sign-in page");
		expect(inPlace()).toHaveLength(2);
	});

	it("stays on the dashboard when the box cannot start", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		box({ start: new Error("busy_other_phone") });
		const view = mount();
		await view.press("Sign the box in");
		await view.findByTestId("wifi-sign-in-error");
		expect(open.mock.calls.every(([, target]) => target === "_blank")).toBe(
			true,
		);
	});

	it("tells what the detour does to this device and when it ends", async () => {
		newTab();
		box({ start: { ...WINDOW, page: PAGE } });
		const view = mount();
		await view.press("Sign the box in");
		await waitFor(() =>
			expect(view.row()?.textContent).toContain(
				m["network.portal.privacyHint"](),
			),
		);
		const time = new Date(Date.now() + 600_000).toLocaleTimeString(undefined, {
			hour: "2-digit",
			minute: "2-digit",
		});
		expect(view.row()?.textContent).toContain(
			m["network.portal.detour"]({ time }),
		);
		expect(view.queryByTestId("wifi-sign-in-proxy")).toBeNull();
	});

	it("keeps the shown time still while the seconds tick", async () => {
		vi.useFakeTimers({ now: new Date(2026, 11, 24, 14, 29, 59, 900) });
		newTab();
		const say = box({ start: { ...WINDOW, page: PAGE } });
		const view = mount();
		await view.press("Sign the box in");
		await vi.advanceTimersByTimeAsync(0);
		const line = () => view.row()?.textContent;
		const shown = line();
		say({ ...WINDOW, page: PAGE, secondsLeft: 598 });
		await vi.advanceTimersByTimeAsync(3_000);
		expect(line()).toBe(shown);
	});

	it.each([
		["ipv4_required", m["network.portal.ipv4_required"]()],
		["not_captive", m["network.portal.not_captive"]()],
		["wifi_changed", m["network.portal.wifi_changed"]()],
		["identity_unavailable", m["network.portal.identity_unavailable"]()],
		["cleanup_required", m["network.portal.cleanup_required"]()],
		["not_on_box_wifi", m["network.portal.not_on_box_wifi"]()],
		// Only here can the box take the web page in another way.
		["proxy_only", m["network.portal.not_on_box_wifi"]()],
		["busy_other_phone", m["network.portal.busy_other_phone"]()],
		["wifi_unavailable", m["network.portal.wifi_unavailable"]()],
		["portal_probe_failed", m["network.portal.unavailable"]()],
	])("closes the tab again and says why: %s", async (code, text) => {
		const { tab } = newTab();
		box({ start: new Error(code) });
		const view = mount();
		await view.press("Sign the box in");
		await waitFor(() =>
			expect(view.getByTestId("wifi-sign-in-error").textContent).toBe(text),
		);
		expect(tab.close).toHaveBeenCalledTimes(1);
		expect(view.getByTestId("wifi-sign-in-start")).toBeTruthy();
		expect(view.queryByTestId("wifi-sign-in-use-proxy") !== null).toBe(
			code === "proxy_only",
		);
	});

	it("offers Open and Cancel although the reply to the press got lost", async () => {
		vi.useFakeTimers();
		newTab();
		const say = box({ start: new Error("Connection reset") });
		const view = mount();
		await view.press("Sign the box in");
		say({ ...WINDOW, page: PAGE });
		await vi.advanceTimersByTimeAsync(3_000);
		expect(view.getByTestId("wifi-sign-in-open")).toBeTruthy();
		expect(view.getByTestId("wifi-sign-in-cancel")).toBeTruthy();
		expect(view.queryByTestId("wifi-sign-in-error")).toBeNull();
	});

	it("asks for another press when the connection to the box came back", async () => {
		newTab();
		box({ start: new NotSentError("reconnected") });
		const view = mount();
		await view.press("Sign the box in");
		await waitFor(() =>
			expect(view.getByTestId("wifi-sign-in-error").textContent).toBe(
				m["network.portal.reconnected"](),
			),
		);
	});
});

describe("a device that reaches the box another way", () => {
	it("gets the proxy to set by hand, and no tab that could not use it", async () => {
		const { open } = newTab();
		let state: unknown = { phase: "idle" };
		portal.mockImplementation(({ action, path }) => {
			if (action === "start") {
				if (path !== "proxy") {
					return Promise.reject(new Error("proxy_only"));
				}
				state = { ...WINDOW, page: PAGE, proxy: PROXY };
			}
			return Promise.resolve(state);
		});
		const view = mount();
		await view.press("Sign the box in");
		const proxy = await waitFor(() =>
			view.getByRole("button", { name: "Use a proxy" }),
		);
		open.mockClear();
		await fireEvent.click(proxy);
		const values = await waitFor(() => view.getByTestId("wifi-sign-in-proxy"));
		expect(started().at(-1)).toEqual({
			action: "start",
			radio: 2,
			incarnation: "venue-2",
			path: "proxy",
		});
		expect(
			[...values.querySelectorAll("dt")].map((term) => [
				term.textContent,
				term.nextElementSibling?.textContent,
			]),
		).toEqual([
			["Address", "192.168.50.1"],
			["Port", "40123"],
			["Username", "box"],
			["Password", "one-time"],
		]);
		expect(view.row()?.textContent).toContain(PAGE);
		expect(open).not.toHaveBeenCalled();
		// The page belongs in the other browser, so no link opens it in this one.
		expect(view.queryByTestId("wifi-sign-in-open")).toBeNull();
		expect(view.row()?.textContent).not.toContain(
			m["network.portal.privacyHint"](),
		);
	});
});

describe("an app that can open a page through a proxy", () => {
	it("gets the proxy as one message and opens the page itself", async () => {
		const postMessage = vi.fn();
		(window as AppHost).captivePortalSignIn = { postMessage };
		const { open } = newTab();
		box({ start: { ...WINDOW, page: PAGE, proxy: PROXY } });
		const view = mount();
		await view.press("Sign the box in");
		await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
		expect(started()[0]).toMatchObject({ path: "proxy" });
		expect(JSON.parse(postMessage.mock.calls[0]?.[0])).toEqual({
			...PROXY,
			page: PAGE,
			secondsLeft: 600,
		});
		expect(open).not.toHaveBeenCalled();
		expect(view.queryByTestId("wifi-sign-in-proxy")).toBeNull();
		await view.press("Open the sign-in page");
		expect(postMessage).toHaveBeenCalledTimes(2);
	});
});

describe("the end of a sign-in", () => {
	async function running(offer: Record<string, unknown> = {}) {
		newTab();
		const say = box({
			start: { ...WINDOW, page: PAGE, ...offer },
			finish: { phase: "needs_sign_in", conn: "hotel" },
		});
		const view = mount();
		await view.press("Sign the box in");
		await waitFor(() => view.getByTestId("wifi-sign-in-cancel"));
		return { view, say };
	}

	it("goes back to the plain line after Cancel", async () => {
		const { view } = await running();
		await view.press("Cancel sign-in");
		await waitFor(() => expect(view.row()?.dataset["view"]).toBe("needed"));
		expect(portal).toHaveBeenCalledWith({ action: "finish" });
	});

	it.each([
		[
			{ phase: "needs_sign_in", conn: "hotel" },
			"closed",
			m["network.portal.closed"](),
		],
		[
			{ phase: "unconfirmed", conn: "hotel" },
			"unavailable",
			m["network.portal.unavailable"](),
		],
		[
			{ phase: "web_available", conn: "hotel", relay: true },
			"available",
			m["network.portal.available"](),
		],
		[
			{ phase: "web_available", conn: "hotel" },
			"available",
			m["network.portal.available"](),
		],
		[
			{ phase: "web_available", conn: "hotel", relay: false },
			"noRelay",
			m["network.portal.noRelay"](),
		],
		[
			{ phase: "checking", conn: "hotel" },
			"checking",
			m["network.portal.checking"](),
		],
	])("says what came of it: %o", async (status, shown, text) => {
		portal.mockResolvedValue(status);
		const view = mount();
		await waitFor(() => expect(view.row()?.dataset["view"]).toBe(shown));
		expect(view.row()?.textContent).toContain(text);
	});

	it("tells it once when the next press fails the same way", async () => {
		newTab();
		portal.mockImplementation(({ action }) =>
			action === "status"
				? Promise.resolve({ phase: "unconfirmed", conn: "hotel" })
				: Promise.reject(new Error("Timeout")),
		);
		vi.useFakeTimers();
		const view = mount();
		await vi.advanceTimersByTimeAsync(0);
		await view.press("Sign the box in");
		await vi.advanceTimersByTimeAsync(3_000);
		expect(
			view.row()?.textContent?.split(m["network.portal.unavailable"]()),
		).toHaveLength(2);
	});

	it("still says it when the sign-in page stood in for the dashboard", async () => {
		// An app without tabs loads the dashboard again on the way back.
		portal.mockResolvedValue({
			phase: "web_available",
			conn: "hotel",
			relay: false,
		});
		const view = mount({ captive: false });
		await waitFor(() => expect(view.row()?.dataset["view"]).toBe("noRelay"));
	});

	it("offers the next sign-in as soon as the box says it is needed", async () => {
		vi.useFakeTimers();
		const say = box({});
		say({ phase: "web_available", conn: "hotel", relay: true });
		const view = mount();
		await vi.advanceTimersByTimeAsync(0);
		expect(view.queryByTestId("wifi-sign-in-start")).toBeNull();
		say({ phase: "idle" });
		await vi.advanceTimersByTimeAsync(3_000);
		expect(view.getByTestId("wifi-sign-in-start")).toBeTruthy();
	});

	it("disappears once the Wi-Fi is online", async () => {
		portal.mockResolvedValue({
			phase: "web_available",
			conn: "hotel",
			relay: true,
		});
		const view = mount();
		await waitFor(() => expect(view.row()?.dataset["view"]).toBe("available"));
		await view.rerender({ captive: false });
		expect(view.row()).toBeNull();
	});

	it("shows nothing of a sign-in to another Wi-Fi", async () => {
		portal.mockResolvedValue({ ...WINDOW, conn: "cafe" });
		const view = mount();
		await waitFor(() => expect(portal).toHaveBeenCalled());
		expect(view.row()?.dataset["view"]).toBe("needed");
	});

	it("offers Close again, with the time it ends anyway, when closing failed", async () => {
		portal.mockResolvedValue({ phase: "cleanup_unknown", secondsLeft: 300 });
		const view = mount();
		const again = await waitFor(() =>
			view.getByRole("button", { name: "Close again" }),
		);
		expect(view.row()?.textContent).toMatch(/ends by itself at \d/);
		portal.mockResolvedValue({ phase: "needs_sign_in", conn: "hotel" });
		await fireEvent.click(again);
		expect(portal).toHaveBeenCalledWith({ action: "finish" });
	});

	it("names no time once it has passed", async () => {
		portal.mockResolvedValue({ phase: "cleanup_unknown", secondsLeft: 0 });
		const view = mount();
		await waitFor(() => view.getByRole("button", { name: "Close again" }));
		expect(view.row()?.textContent).not.toMatch(/ends by itself/);
	});

	it("drops an answer that was asked for before the press", async () => {
		newTab();
		let late: (status: unknown) => void = () => undefined;
		portal.mockImplementation(({ action }) =>
			action === "status"
				? new Promise((resolve) => {
						late = resolve;
					})
				: Promise.resolve({ ...WINDOW, page: PAGE }),
		);
		const view = mount();
		await waitFor(() => expect(portal).toHaveBeenCalledTimes(1));
		const stale = late;
		await view.press("Sign the box in");
		await waitFor(() => expect(view.row()?.dataset["view"]).toBe("signing_in"));
		stale({ phase: "idle" });
		await Promise.resolve();
		expect(view.row()?.dataset["view"]).toBe("signing_in");
	});
});
