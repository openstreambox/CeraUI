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
	[
		"Settings → System Logs",
		"navigation.settings",
		"settings.index.logs",
		[
			"live.encoder.applyPhase.reasonUnknown",
			"live.startFailure.notRetriable",
			"live.startFailure.retriedThenFailed",
			"network.modem.refusal.writeFailed",
			"network.modem.usbMode.reason.transaction_error",
			"notifications.updateRefusedGeneric",
			"settings.updates.cleanup_warning.post_clean_failed",
			"settings.updates.credentials.rejectedBody",
			"settings.updates.failedReasonGeneric",
			"settings.updates.kernel.reason.generic",
			"settings.updates.refusal.generic",
			"settings.updates.update_preflight_failed.apt_config_failed",
			"settings.updates.update_preflight_failed.archive_path_invalid",
			"settings.updates.update_preflight_failed.insufficient_space",
			"settings.updates.update_preflight_failed.pre_clean_failed",
			"settings.updates.update_preflight_failed.stat_failed",
			"settings.updates.update_preflight_failed.statfs_failed",
			"settings.updates.update_preflight_failed.value_out_of_range",
		],
	],
	[
		"Settings → Software Updates",
		"navigation.settings",
		"settings.index.updates",
		[
			"notifications.ceraliveUpdateAvailable",
			"notifications.ceraliveUpdateFailed",
		],
	],
	[
		"Settings → Cellular Features",
		"navigation.settings",
		"settings.index.modemCapabilities",
		["network.modem.sections.capability.moduleDisabled"],
	],
] as const;

describe("catalog consistency fixes", () => {
	it("renders wifiSelector.dialog.availableNetworks with no undefined, stray placeholder, or raw key fallback", () => {
		const key = "wifiSelector.dialog.availableNetworks";
		const render = m[key];
		expect(render).toBeDefined();
		for (const locale of ALL_LOCALES) {
			const text = render?.(undefined, { locale }) ?? "";
			expect(text.length, locale).toBeGreaterThan(0);
			expect(text, locale).not.toBe(key);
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
		for (const [phrase, rootKey, targetKey, pinnedKeys] of SETTINGS_PATHS) {
			const matched = Object.entries(en)
				.filter(
					([, value]) => typeof value === "string" && value.includes(phrase),
				)
				.map(([key]) => key);
			const keys = [...new Set([...pinnedKeys, ...matched])];
			expect(keys.length, phrase).toBeGreaterThanOrEqual(pinnedKeys.length);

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
				(
					catalog["notifications.updatesAvailableMessage"] as string
				).toLowerCase(),
				locale,
			).toContain((catalog["settings.index.updates"] as string).toLowerCase());
		}
	});

	it("matches pt-BR receiver_unreachable to the actual SRT Stream ID field label", () => {
		const pt = readCatalog("pt-BR");
		expect(pt["live.startFailure.class.receiver_unreachable"] as string).toContain(
			pt["settings.srtStreamId"] as string,
		);
	});
});
