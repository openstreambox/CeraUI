import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { reloadOnceAfterFetchFailure } from "./reload-once";

const fetchFailure = new TypeError(
	"Failed to fetch dynamically imported module: https://device.local/assets/language-de.js",
);

describe("reload after a failed file fetch", () => {
	const reload = vi.fn();
	const fetchMock = vi.fn<(url: string) => Promise<{ ok: boolean }>>();

	beforeEach(() => {
		reload.mockClear();
		fetchMock.mockReset().mockResolvedValue({ ok: true });
		vi.stubGlobal("location", { reload });
		vi.stubGlobal("fetch", fetchMock);
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		window.__ceraReloadPending = undefined;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		sessionStorage.clear();
	});

	it("allows one reload across failed documents in the same tab", async () => {
		expect(reloadOnceAfterFetchFailure(fetchFailure)).toBe(true);
		expect(window.__ceraReloadPending).toBe(true);
		await vi.runAllTimersAsync();
		expect(reload).toHaveBeenCalledTimes(1);

		expect(reloadOnceAfterFetchFailure(fetchFailure)).toBe(false);
		await vi.runAllTimersAsync();
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("waits until the device answers, whatever the browser says about the network", async () => {
		vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
		fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
		expect(reloadOnceAfterFetchFailure(fetchFailure)).toBe(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(reload).not.toHaveBeenCalled();
		expect(window.__ceraReloadPending).toBe(true);

		vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
		fetchMock.mockResolvedValue({ ok: true });
		await vi.runAllTimersAsync();
		expect(reload).toHaveBeenCalledTimes(1);
		// The device's own address: its hotspot may have no internet.
		expect(new Set(fetchMock.mock.calls.map(([url]) => url))).toEqual(
			new Set(["/?reachable"]),
		);
	});

	it.each([
		new TypeError("Cannot read properties of undefined"),
		new Error(fetchFailure.message),
	])("does not reload for another exception: %s", async (error) => {
		expect(reloadOnceAfterFetchFailure(error)).toBe(false);
		expect(window.__ceraReloadPending).toBeUndefined();
		await vi.runAllTimersAsync();
		expect(reload).not.toHaveBeenCalled();
	});

	it("does not reload when storage rejects the reservation", async () => {
		vi.stubGlobal("sessionStorage", {
			getItem: () => null,
			setItem: () => {
				throw new DOMException("Storage is blocked", "QuotaExceededError");
			},
		});
		expect(reloadOnceAfterFetchFailure(fetchFailure)).toBe(false);
		await vi.runAllTimersAsync();
		expect(reload).not.toHaveBeenCalled();
	});
});
