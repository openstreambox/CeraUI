import { describe, expect, it } from "bun:test";
import { ALL_LOCALES, readCatalog } from "./helpers/catalog.js";

const upstream = async (locale: string): Promise<Record<string, unknown>> =>
	Bun.file(new URL(`../messages/${locale}.json`, import.meta.url)).json();

describe("sign-in copy speaks of the device and its password", () => {
	const keys = [
		"auth.help.createPasswordDescription",
		"auth.usePassword",
		"connection.sessionExpired",
	];
	for (const locale of ALL_LOCALES) {
		it(`${locale} replaces every upstream sign-in text`, async () => {
			const before = await upstream(locale);
			const catalog = readCatalog(locale);
			for (const key of keys) expect(catalog[key]).not.toBe(before[key]);
		});
	}
	it("English names no account, no authentication and no functionalities", () => {
		const catalog = readCatalog("en");
		for (const key of keys)
			expect(String(catalog[key])).not.toMatch(
				/account|authenticat|functionalit/i,
			);
	});
});

describe("the system image hint admits the restart after a failed version", () => {
	const key = "settings.updates.automation.systemHint";
	for (const locale of ALL_LOCALES) {
		it(`${locale} no longer says that the device never restarts by itself`, async () => {
			expect(readCatalog(locale)[key]).not.toBe((await upstream(locale))[key]);
		});
	}
	it("English names the one case", () => {
		const text = String(readCatalog("en")[key]);
		expect(text).not.toMatch(/never/i);
		expect(text).toMatch(/only if a new version fails its startup check/);
	});
});
