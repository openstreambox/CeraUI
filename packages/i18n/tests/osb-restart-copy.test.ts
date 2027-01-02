import { describe, expect, it } from "bun:test";
import { ALL_LOCALES, readCatalog } from "./helpers/catalog";

// The hold-to-restart hint is how screen-reader and switch users find the plain
// button, so it has to name that button exactly as it is labelled.
describe("restart copy on a box without an encoder", () => {
	for (const locale of ALL_LOCALES) {
		it(`${locale} names the plain button in the hold hint as it is labelled`, () => {
			const catalog = readCatalog(locale);
			const label = (catalog["live.phone.restartNoHold"] as string).normalize("NFC");
			expect(label.length).toBeGreaterThan(0);
			expect((catalog["live.phone.restartHoldHint"] as string).normalize("NFC")).toContain(label);
		});

		it(`${locale} says something else for each saved setup`, () => {
			const catalog = readCatalog(locale);
			const lines = ["", "Moblin", "Srt", "Internet"].map((way) => catalog[`live.phone.restartCost${way}`]);
			expect(lines.every((line) => typeof line === "string" && line.length > 0)).toBe(true);
			expect(new Set(lines).size).toBe(4);
		});
	}
});
