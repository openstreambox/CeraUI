// @vitest-environment jsdom
/**
 * `switchLocale()` against the real language files. The component setup registered
 * the whole catalog statically, so this file takes a registry of its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Facade = typeof import("@ceraui/i18n/svelte");

const gate = vi.hoisted(() => ({
	loads: new Map<string, PromiseWithResolvers<void>>(),
}));

vi.mock("../../../../packages/i18n/generated/registry.js", async () => {
	const real = await vi.importActual<{
		ensureLocale(locale: string): Promise<void>;
	}>("../../../../packages/i18n/generated/registry.js?unregistered");
	return {
		...real,
		ensureLocale: async (locale: string) => {
			await gate.loads.get(locale)?.promise;
			await real.ensureLocale(locale);
		},
	};
});

const facade: Facade = await import("@ceraui/i18n/svelte");
const { getLocale, isLocaleLoaded, isLocaleLoading, m, switchLocale } = facade;
const beforeAnyFile = m["live.setup.title"]?.();

function hold(locale: string): PromiseWithResolvers<void> {
	const load = Promise.withResolvers<void>();
	gate.loads.set(locale, load);
	return load;
}

beforeEach(async () => {
	gate.loads.clear();
	await switchLocale("en");
});
afterEach(() => gate.loads.clear());

describe("switchLocale", () => {
	it("starts from nothing here, so the text below comes out of the files", () => {
		expect(beforeAnyFile).toBe("live.setup.title");
	});

	it("keeps the page's language until the new one is loaded", async () => {
		expect(isLocaleLoaded("de")).toBe(false);
		const file = hold("de");
		const switched = switchLocale("de");
		expect(isLocaleLoading()).toBe(true);
		expect(getLocale()).toBe("en");
		expect(document.documentElement.lang).toBe("en");
		expect(m["live.setup.title"]?.()).toBe("Stream setup");

		file.resolve();
		expect(await switched).toBe("de");
		expect(isLocaleLoading()).toBe(false);
		expect(document.documentElement.lang).toBe("de");
		expect(m["live.setup.title"]?.()).not.toBe("Stream setup");
		expect(m["live.setup.title"]?.()).not.toBe("live.setup.title");
	});

	it("ends in the language chosen last, whatever arrives first", async () => {
		const slow = hold("ja");
		const first = switchLocale("ja");
		expect(await switchLocale("ar")).toBe("ar");
		slow.resolve();
		expect(await first).toBe("ar");
		expect(getLocale()).toBe("ar");
		expect(document.documentElement.dir).toBe("rtl");
		expect(isLocaleLoading()).toBe(false);
	});

	it("changes nothing when the file cannot be loaded", async () => {
		const file = hold("ko");
		const switched = switchLocale("ko");
		file.reject(new TypeError("Failed to fetch"));
		await expect(switched).rejects.toThrow("Failed to fetch");
		expect(getLocale()).toBe("en");
		expect(isLocaleLoading()).toBe(false);
		expect(m["live.setup.title"]?.()).toBe("Stream setup");
	});
});
