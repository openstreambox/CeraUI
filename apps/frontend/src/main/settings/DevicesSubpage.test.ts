// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const navigateToDestination = vi.hoisted(() => vi.fn());
const helperOffer = vi.hoisted(() => vi.fn());
vi.mock("$lib/stores/navigation-lazy", () => ({ navigateToDestination }));
vi.mock("$lib/rpc/client", () => ({ rpc: { devices: { helperOffer } } }));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => undefined,
}));

import DevicesSubpage from "./DevicesSubpage.svelte";

beforeEach(() => {
	navigateToDestination.mockReset();
	helperOffer.mockReset();
	helperOffer.mockResolvedValue({ ok: false });
});

describe("Settings › Devices, Back", () => {
	it("returns to the Settings index when opened from Settings", async () => {
		const onClose = vi.fn();
		const view = render(DevicesSubpage, {
			props: { origin: "settings", onClose },
		});
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(view.getByTestId("devices-title")),
		);
		const back = view.getByTestId("devices-back");
		expect(back.textContent?.trim()).toBe("Settings");
		await fireEvent.click(back);
		expect(onClose).toHaveBeenCalledOnce();
		expect(navigateToDestination).not.toHaveBeenCalled();
		expect(helperOffer).toHaveBeenCalledOnce();
	});

	it.each([
		["network", "Network"],
		["live", "Live"],
	] as const)("returns to %s when opened from there", async (origin, label) => {
		const onClose = vi.fn();
		const view = render(DevicesSubpage, { props: { origin, onClose } });
		const back = view.getByTestId("devices-back");
		expect(back.textContent?.trim()).toBe(label);
		await fireEvent.click(back);
		await vi.waitFor(() =>
			expect(navigateToDestination).toHaveBeenCalledExactlyOnceWith(origin),
		);
		// Leaving Settings: the Settings row must not take focus first.
		expect(onClose).toHaveBeenCalledExactlyOnceWith(false);
	});
});
