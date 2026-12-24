// @vitest-environment jsdom
import { getLocale } from "@ceraui/i18n/svelte";
import { flushSync } from "svelte";
import { expect, it, vi } from "vitest";

import { chooseLanguage, loadBootLanguage } from "./app-language";

const stored = () => {
	flushSync();
	return JSON.parse(localStorage.getItem("locale") ?? "null");
};

// With the real store: it used to save English before anybody had chosen, so the
// phone's own language never had a chance.
it("starts in the phone's language and saves nothing until somebody picks one", async () => {
	vi.spyOn(navigator, "language", "get").mockReturnValue("de-DE");

	await loadBootLanguage();
	expect(getLocale()).toBe("de");
	expect(stored()).toBeNull();

	await chooseLanguage("en");
	expect(getLocale()).toBe("en");
	expect(stored()).toMatchObject({ code: "en" });

	await loadBootLanguage();
	expect(getLocale()).toBe("en");
});
