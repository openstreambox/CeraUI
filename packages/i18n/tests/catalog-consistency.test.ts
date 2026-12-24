import { describe, expect, it } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	ALL_LOCALES,
	NON_BASE_LOCALES,
	readCatalog,
} from "./helpers/catalog.js";

const GENERATED = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"generated",
);

const { m } = (await import(join(GENERATED, "registry.js"))) as {
	m: Record<
		string,
		(inputs?: Record<string, unknown>, options?: { locale: string }) => string
	>;
};

const SETTINGS_PATHS = [
	["Settings → System Logs", "navigation.settings", "settings.index.logs"],
	[
		"Settings → Software Updates",
		"navigation.settings",
		"settings.index.updates",
	],
	[
		"Settings → Cellular Features",
		"navigation.settings",
		"settings.index.modemCapabilities",
	],
] as const;

describe("catalog consistency fixes", () => {
	it("renders wifiSelector.dialog.availableNetworks with no undefined or stray placeholder", () => {
		const render = m["wifiSelector.dialog.availableNetworks"];
		expect(render).toBeDefined();
		for (const locale of ALL_LOCALES) {
			const text = render?.(undefined, { locale }) ?? "";
			expect(text.length, locale).toBeGreaterThan(0);
			expect(text, locale).not.toContain("undefined");
			expect(text, locale).not.toContain("{network}");
		}
	});

	it("translates errorBoundary.retry in every non-English locale", () => {
		const enRetry = readCatalog("en")["errorBoundary.retry"];
		for (const locale of NON_BASE_LOCALES) {
			expect(readCatalog(locale)["errorBoundary.retry"], locale).not.toBe(
				enRetry,
			);
		}
	});

	it("matches Settings navigation paths to each locale's real labels", () => {
		const en = readCatalog("en");
		for (const [phrase, rootKey, targetKey] of SETTINGS_PATHS) {
			const keys = Object.entries(en)
				.filter(
					([, value]) => typeof value === "string" && value.includes(phrase),
				)
				.map(([key]) => key);
			expect(keys.length, phrase).toBeGreaterThan(0);

			for (const locale of ALL_LOCALES) {
				const catalog = readCatalog(locale);
				const rootLabel = (catalog[rootKey] as string).toLowerCase();
				const targetLabel = (catalog[targetKey] as string).toLowerCase();
				for (const key of keys) {
					const text = (catalog[key] as string).toLowerCase();
					expect(text, `${locale}:${key} missing ${rootKey}`).toContain(
						rootLabel,
					);
					expect(text, `${locale}:${key} missing ${targetKey}`).toContain(
						targetLabel,
					);
				}
			}
		}
	});

	it("matches Software Updates label in notifications.updatesAvailableMessage", () => {
		for (const locale of ALL_LOCALES) {
			const catalog = readCatalog(locale);
			expect(
				(catalog["notifications.updatesAvailableMessage"] as string).toLowerCase(),
				locale,
			).toContain((catalog["settings.index.updates"] as string).toLowerCase());
		}
	});
});
