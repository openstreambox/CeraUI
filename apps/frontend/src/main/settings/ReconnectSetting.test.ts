// @vitest-environment jsdom
/**
 * The box's reconnect settings: on by default with two minutes, saved through
 * `streaming.setReconnect`, and adopted from what the device persisted.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import ReconnectSetting from "./ReconnectSetting.svelte";

const state = vi.hoisted(() => ({
	config: {} as { auto_reconnect?: boolean; auto_reconnect_max_s?: number },
	setReconnect: vi.fn(),
}));
vi.mock("$lib/rpc/client", () => ({
	// osCommand asks for it when a call throws.
	ConnectionResetError: class extends Error {},
	rpc: { streaming: { setReconnect: state.setReconnect } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => state.config,
}));
beforeAll(() => {
	// Opening a select needs these; jsdom has none of them.
	window.matchMedia ??= vi.fn().mockImplementation((query: string) => ({
		matches: true,
		media: query,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	}));
	const proto = window.Element.prototype as unknown as Record<string, unknown>;
	proto.hasPointerCapture ??= vi.fn(() => false);
	proto.setPointerCapture ??= vi.fn();
	proto.releasePointerCapture ??= vi.fn();
	proto.scrollIntoView ??= vi.fn();
});
beforeEach(() => {
	state.config = {};
	state.setReconnect.mockReset();
});

it("is on with two minutes when the device has no setting yet", () => {
	const view = render(ReconnectSetting);
	const control = view.getByRole("switch", {
		name: "Reconnect after losing every link",
	});
	expect(control.getAttribute("aria-checked")).toBe("true");
	expect(
		view.getByTestId("settings-auto-reconnect-max").textContent?.trim(),
	).toBe("2 min");
});

it("turns reconnecting off on the device and adopts what it persisted", async () => {
	state.setReconnect.mockResolvedValue({
		success: true,
		applied: { enabled: false, max_s: 120 },
	});
	const view = render(ReconnectSetting);
	const control = view.getByRole("switch", {
		name: "Reconnect after losing every link",
	});
	await fireEvent.click(control);
	await waitFor(() =>
		expect(state.setReconnect).toHaveBeenCalledWith({ enabled: false }),
	);
	await waitFor(() =>
		expect(control.getAttribute("aria-checked")).toBe("false"),
	);
	// The time limit has nothing to bound while reconnecting is off.
	expect(
		view
			.getByTestId("settings-auto-reconnect-max")
			.hasAttribute("data-disabled"),
	).toBe(true);
});

it("shows a stored time limit that is not one of the choices", () => {
	state.config = { auto_reconnect_max_s: 90 };
	const view = render(ReconnectSetting);
	expect(
		view.getByTestId("settings-auto-reconnect-max").textContent?.trim(),
	).toBe("1.5 min");
});

it("lets the same time limit be picked again after its save failed", async () => {
	state.setReconnect.mockRejectedValue(new Error("not connected"));
	const view = render(ReconnectSetting);
	const limit = view.getByTestId("settings-auto-reconnect-max");
	for (const attempt of [1, 2]) {
		await waitFor(() =>
			expect(limit.hasAttribute("data-disabled")).toBe(false),
		);
		await fireEvent.keyDown(limit, { key: "ArrowDown" });
		const fiveMinutes = await screen.findByRole("option", { name: "5 min" });
		await fireEvent.pointerUp(fiveMinutes);
		await fireEvent.click(fiveMinutes);
		flushSync();
		await waitFor(() =>
			expect(state.setReconnect).toHaveBeenCalledTimes(attempt),
		);
		expect(limit.textContent?.trim()).toBe("2 min");
	}
	expect(state.setReconnect).toHaveBeenLastCalledWith({ max_s: 300 });
});
