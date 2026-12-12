import { setLocale } from "@ceraui/i18n/svelte";
import { fireEvent, render } from "@testing-library/svelte";
import { toPng } from "html-to-image";
import { afterEach, expect, it, vi } from "vitest";

import { addScreenshot, clearScreenshots } from "$lib/stores/screenshot.svelte";
import ScreenshotUtility from "./screenshot-utility.svelte";

afterEach(() => {
	clearScreenshots();
	setLocale("en");
});

it.each([
	["en", 1, "Download ZIP (1 file)"],
	["ar", 2, "تحميل ZIP (2 ملفان)"],
] as const)(
	"uses the same visible and accessible ZIP label in %s for %i files",
	(locale, count, label) => {
		setLocale(locale);
		for (let i = 0; i < count; i++) {
			addScreenshot({
				filename: `image-${i}.png`,
				blob: new Blob(),
				theme: "dark",
				type: "desktop",
			});
		}
		const { getByRole } = render(ScreenshotUtility);
		const button = getByRole("button", { name: label });
		expect(button.textContent?.trim()).toBe(label);
	},
);

vi.mock("html-to-image", () => ({ toPng: vi.fn() }));

it("excludes sensitive fields from the actual capture options", async () => {
	vi.useFakeTimers();
	const logError = vi.spyOn(console, "error").mockImplementation(() => {});
	const capture = vi
		.mocked(toPng)
		.mockRejectedValueOnce(new Error("Stop after the first capture"));
	try {
		const { getByRole } = render(ScreenshotUtility);
		await fireEvent.click(
			getByRole("button", {
				name: "Capture all screenshots in dark and light themes",
			}),
		);
		await vi.runAllTimersAsync();

		expect(capture).toHaveBeenCalledOnce();
		const filter = capture.mock.calls[0]?.[1]?.filter;
		const address = document.createElement("input");
		address.value = "https://updates.example.invalid/channel-123";
		address.setAttribute("data-screenshot-private", "");
		expect(filter?.(address)).toBe(false);
		expect(filter?.(document.createElement("input"))).toBe(true);
	} finally {
		vi.useRealTimers();
		logError.mockRestore();
		capture.mockReset();
	}
});
