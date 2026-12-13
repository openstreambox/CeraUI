// @vitest-environment jsdom
import type { ConfigMessage } from "@ceraui/rpc/schemas";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { beforeEach, expect, it, vi } from "vitest";

import {
	publishConfig,
	resetConfigFeed,
} from "../__fixtures__/settings-config-feed.svelte";
import PortalSetting from "./PortalSetting.svelte";

const state = vi.hoisted(() => ({ portal: vi.fn() }));
vi.mock("$lib/rpc/client", () => ({ rpc: { wifi: { portal: state.portal } } }));
vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const feed = await import("../__fixtures__/settings-config-feed.svelte");
	return { getConfig: feed.getConfigFeed };
});

const saved = (enabled: boolean) =>
	publishConfig({ captive_portal_enabled: enabled } as ConfigMessage);

// The backend saves, broadcasts the new config, then replies.
function savesAndBroadcasts() {
	state.portal.mockImplementation(({ enabled }: { enabled: boolean }) => {
		saved(enabled);
		return Promise.resolve({ phase: "idle" });
	});
}

function deferred() {
	let resolve!: (value: unknown) => void;
	const promise = new Promise((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

beforeEach(() => {
	resetConfigFeed();
	state.portal.mockReset();
});

it("starts disabled and saves an explicit experimental opt-in", async () => {
	savesAndBroadcasts();
	const view = render(PortalSetting, { props: { open: true } });
	const control = view.getByRole("switch", {
		name: "Wi-Fi sign-in (experimental)",
	});
	expect(control.getAttribute("aria-checked")).toBe("false");
	await fireEvent.click(control);
	await waitFor(() =>
		expect(state.portal).toHaveBeenCalledWith({
			action: "configure",
			enabled: true,
		}),
	);
	await waitFor(() =>
		expect(control.getAttribute("aria-checked")).toBe("true"),
	);
	await fireEvent.click(control);
	await waitFor(() =>
		expect(state.portal).toHaveBeenLastCalledWith({
			action: "configure",
			enabled: false,
		}),
	);
	await waitFor(() =>
		expect(control.getAttribute("aria-checked")).toBe("false"),
	);
});

it("leaves a failed opt-in disabled and explains the failure", async () => {
	state.portal.mockRejectedValue(new Error("disk full"));
	vi.spyOn(console, "error").mockImplementation(() => {});
	const view = render(PortalSetting, { props: { open: true } });
	const control = view.getByRole("switch");
	await fireEvent.click(control);
	await waitFor(() =>
		expect(view.getByRole("status").textContent).toContain(
			"could not be saved",
		),
	);
	expect(control.getAttribute("aria-checked")).toBe("false");
	expect(view.getByRole("status").textContent).not.toContain("Try again.");
});

it("retries the same requested value after a failed save", async () => {
	state.portal.mockRejectedValueOnce(new Error("disk full"));
	vi.spyOn(console, "error").mockImplementation(() => {});
	const view = render(PortalSetting, { props: { open: true } });
	await fireEvent.click(view.getByRole("switch"));
	await waitFor(() =>
		expect(view.getByRole("status").textContent).toContain(
			"could not be saved",
		),
	);
	savesAndBroadcasts();
	await fireEvent.click(view.getByRole("button", { name: "Try again" }));
	await waitFor(() =>
		expect(view.getByRole("switch").getAttribute("aria-checked")).toBe("true"),
	);
	expect(state.portal.mock.calls).toEqual([
		[{ action: "configure", enabled: true }],
		[{ action: "configure", enabled: true }],
	]);
	expect(view.queryByRole("status")).toBeNull();
});

it("shows the last saved value when another client's save lands before this reply", async () => {
	const reply = deferred();
	state.portal.mockImplementation(() => {
		saved(true);
		return reply.promise;
	});
	const view = render(PortalSetting, { props: { open: true } });
	const control = view.getByRole("switch");
	await fireEvent.click(control);
	await waitFor(() => expect(state.portal).toHaveBeenCalledTimes(1));
	// Another client turns it off before this client's reply arrives.
	saved(false);
	reply.resolve({ phase: "idle" });
	await waitFor(() => expect(control.getAttribute("aria-busy")).toBe("false"));
	expect(control.getAttribute("aria-checked")).toBe("false");
});

it("keeps keyboard focus inside the dialog while a save runs", async () => {
	const reply = deferred();
	state.portal.mockImplementation(async ({ enabled }: { enabled: boolean }) => {
		await reply.promise;
		saved(enabled);
		return { phase: "idle" };
	});
	const view = render(PortalSetting, { props: { open: true } });
	const control = view.getByRole("switch");
	const region = view.getByTestId("portal-setting");
	control.focus();
	await fireEvent.click(control);
	await waitFor(() => expect(state.portal).toHaveBeenCalledTimes(1));
	expect(document.activeElement).toBe(region);
	reply.resolve(undefined);
	await waitFor(() => expect(document.activeElement).toBe(control));
	expect(control.getAttribute("aria-checked")).toBe("true");
});
