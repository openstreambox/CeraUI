// @vitest-environment jsdom
import { LOCALES } from "@ceraui/i18n/svelte";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import LocaleSelector from "./locale-selector.svelte";

const chooseLanguage = vi.hoisted(() =>
	vi.fn<(code: string) => Promise<void>>(),
);
const loading = vi.hoisted(() => ({ read: () => false }));

vi.mock("$lib/i18n/app-language", () => ({ chooseLanguage }));
vi.mock(
	"@ceraui/i18n/svelte",
	async (
		importOriginal: () => Promise<typeof import("@ceraui/i18n/svelte")>,
	) => ({ ...(await importOriginal()), isLocaleLoading: () => loading.read() }),
);

const state = new SvelteMap([["loading", false]]);

beforeEach(() => {
	chooseLanguage.mockReset().mockResolvedValue();
	loading.read = () => state.get("loading") === true;
	state.set("loading", false);
});
afterEach(cleanup);

describe("language picker", () => {
	it("offers every language and hands the picked one over", async () => {
		render(LocaleSelector);
		await fireEvent.keyDown(screen.getByTestId("locale-selector"), {
			key: "Enter",
		});
		for (const { code, name } of LOCALES) {
			expect(
				(await screen.findByTestId(`locale-option-${code}`)).textContent,
			).toContain(name);
		}
		await fireEvent.click(screen.getByTestId("locale-option-de"));
		expect(chooseLanguage).toHaveBeenCalledExactlyOnceWith("de");
	});

	it("shows that the language is on its way", async () => {
		render(LocaleSelector);
		const button = screen.getByTestId("locale-selector");
		expect(button.getAttribute("aria-busy")).toBe("false");
		state.set("loading", true);
		await tick();
		expect(button.getAttribute("aria-busy")).toBe("true");
		expect(button.querySelector(".lucide-loader-circle")).not.toBeNull();
	});
});
